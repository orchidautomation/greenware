import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { loadFactory, PACKAGE_ROOT } from "../core/factory.ts";
import { RUN_STATUSES } from "../core/meter.ts";
import { parseCsv } from "../core/suppression.ts";
import { readJson, sha256, writeJson } from "../core/fsutil.ts";
import { toolTypeProblem } from "../core/step-fields.ts";
import { z } from "zod";
import { commandPath } from "./classes.ts";
import { holdsRecordSamples, RECORD_SAMPLE_REFUSAL } from "./triggers.ts";
import { triggerAudience } from "../core/golive.ts";
import { type FaultRule, faultError, loadTwinConfig, nextFault, nextRunCost, runTicks, saveTwinConfig, twinDir, twinLockPath } from "./twin-faults.ts";
import { emptyLifecycles, LIFECYCLE_COMMANDS, Lifecycles, twinLifecycle } from "./twin-lifecycles.ts";
import { sleepSync, withTwinLock } from "./twin-store.ts";
import { invalidOption as invalidOptionOf, PINNED_CLAY_VERSION, type ParsedArgs, parseClayArgs, recordedCommands } from "./twin-args.ts";
import pinnedCatalog from "./commands.json" with { type: "json" };
import { accountAgentProblem, accountIdIssue, Claygent, createAccountAgent, isAccountAgent, SOURCES, syncClaygent, upgradeToAccountAgent } from "./twin-agents.ts";
import { type CodeBudget, CodeUnavailable, runHandlers } from "./twin-code.ts";
import { SEARCH_RECORDS } from "./twin-directory.ts";
import { assertFilter, companiesOf, DEAL_FIELDS, deals, enterWorld, type EntityType, type FieldTypes, fieldValues, InvalidScope, isParseError, matchFilter, RECORDS, runQuery, searchCalls, UnmodelledScope } from "./twin-records.ts";
import { type ExportedRun, RUN_EXPORT_COMMANDS, RunExport, runExport } from "./twin-run-export.ts";
import { compileRunQuery, entriesPage, leavesAndReenters, listStep, nodeViews, progressOf, RUN_QUERY_REFERENCE, stepRows } from "./twin-run-views.ts";
import { AUDIENCE_LOOKUP, lookupAudiences, lookupByIssue } from "./audience-lookup.ts";
import { type Job, type Node, type Ran, runCost, runGraph, Step, triggerOutput, type World } from "./twin-runs.ts";
import { readSavedRecords, type SavedRecords, savedRecordsPath, saveOnRecord, withSaved } from "./twin-saved-records.ts";
import { outputProblem, schemaOf, schemaProblem } from "./twin-simulate.ts";
import { COMPANY_OWNERS, DEFAULT_WORKSPACE, ownRead, REALISTIC, SOURCE_FILTER, startingState, statePath, wantedWorkspace, worldOf } from "./twin-world/index.ts";

/**
 * A stateful digital twin of the Clay Workflows CLI (StrongDM's "digital twin" idea).
 * It reproduces the shapes and the traps agents hit on the real CLI, with no account or credits:
 * - `nodes update` replaces `incomingEdges` wholesale (edges you leave out disappear)
 * - edges carry `wfe_` ids on the read side, and every `nodes update` re-creates the node's incoming edges with new
 *   ids (same endpoints); reads show each node's `outgoingEdges` too
 * - `graph validate` exits 0 with valid=false; conditionals need an `isDefaultRoute` edge;
 *   tool nodes need exactly one `tools` entry; agent nodes need a prompt
 * - `defaultTargetNodeId` passes validation but the run fails with "no default route connected"
 * - every graph edit takes a snapshot, a settings-only trigger edit does not; publish pins the latest snapshot
 * - arguments and flags are checked against what `clay --help` declares (fixtures/twin/clay-<version>.json,
 *   recorded by scripts/record-twin-help.ts), so a call live Clay refuses is refused here too. A twin models the
 *   pinned CLI unless built with another recorded `cliVersion` (tests of a release before the pin moves to it)
 * - search counts and id pages are computed from the filter, over a small set of records (twin-records.ts): companies,
 *   people, and deals linked to companies; a field the workspace doesn't have is refused by name
 * - a workspace starts empty (no audiences, no ledger fields) unless GW_TWIN_WORKSPACE=seeded, or =realistic for the
 *   large invented client of twin-world/, whose records then answer every read
 * - a run follows the graph and records each step (twin-runs.ts): conditions, references, Repeat and Python code nodes
 *   are computed; searches and enrichment answer from the workspace's own companies and people (twin-directory.ts), AI
 *   answers fixed values, both marked as simulated; a write changes no record
 * Commands it does not simulate fall back to recorded fixtures (see clayx).
 */

const Edge = z.object({ id: z.string().optional(), sourceNode: z.string(), ruleId: z.string().optional(), routeId: z.string().optional(), transitionId: z.string().optional(), isDefaultRoute: z.boolean().optional() });
const NodeRec = z.record(z.string(), z.unknown()).and(z.object({ id: z.string(), nodeType: z.string(), name: z.string() }));
const Row = z.object({
  id: z.string(), origin: z.string(), label: z.string(), inputs: z.record(z.string(), z.unknown()),
  record: z.object({ id: z.number() }).optional(), lastRun: z.object({ id: z.string() }).optional(), createdAt: z.string(),
});
const Trigger = z.object({
  id: z.string(), nodeId: z.string(), triggerType: z.string(),
  settings: z.record(z.string(), z.unknown()).default({}), status: z.string().default("draft"),
  testRows: z.array(Row).default([]), seeded: z.boolean().default(false), drawn: z.number().default(0),
  /** The rows of a file uploaded with `triggers csv upload`. Without one, a csv_upload trigger holds CSV_ROWS. */
  csvRows: z.array(z.record(z.string(), z.string())).optional(),
  // The version a live trigger runs, when it isn't the published one.
  pinnedSnapshotId: z.string().optional(),
});
const Run = z.object({ id: z.string(), workflowId: z.string(), rowId: z.string(), snapshotId: z.string(), startedAt: z.string().optional(), status: z.string(), queuedAt: z.number().optional(), readyAt: z.number().optional(), error: z.string().optional(), dataCreditsUsed: z.number(), actionCreditsUsed: z.number(), triggerId: z.string().optional(), batchId: z.string().optional() });
/** What a run did, in a file of its own beside the state: step payloads would make every later twin call read them. */
const RunRecord = z.object({ input: z.record(z.string(), z.unknown()), steps: z.array(Step) });
/** `graph`: what it captured, kept for the latest and the published snapshot only. */
const Snapshot = z.object({ id: z.string(), hash: z.string(), createdAt: z.string(), nodeCount: z.number(), edgeCount: z.number(), graph: z.object({ nodes: z.array(z.record(z.string(), z.unknown())), edges: z.array(z.unknown()) }).optional() });
const Workflow = z.object({
  id: z.string(),
  type: z.literal("subworkflow").optional(),
  name: z.string(),
  createdAt: z.string(),
  publishedSnapshotId: z.string().nullable().default(null),
  // Clay may leave publishedSnapshotId out when the server doesn't know it: in the list only, or wherever it is asked.
  publicationUnknown: z.enum(["list", "everywhere"]).optional(),
  // For tests: a server that doesn't say when it was made.
  createdUnknown: z.boolean().optional(),
  versions: z.number().default(0),
  /** Each version ever published, as `workflows versions list` shows them. */
  versionLog: z.array(z.object({ id: z.string(), number: z.number(), publishedAt: z.string() })).default([]),
  budgetId: z.string().nullable().default(null),
  onNodeFailure: z.string().nullable().default(null),
  triggers: z.array(Trigger).default([]),
  nodes: z.array(NodeRec).default([]),
  groups: z.array(z.object({ id: z.string(), name: z.string(), nodeIds: z.array(z.string()) })).default([]),
  snapshots: z.array(Snapshot).default([]),
  // What each published version holds, by snapshot id: the draft moves on without changing it.
  publishedGraphs: z.record(z.string(), z.object({ nodes: z.array(NodeRec), triggers: z.array(Trigger) })).default({}),
  // A function draft's outputs (Clay CLI 1.32 get-outputs / set-outputs / upsert-outputs): draft only, never published.
  outputSchema: z.looseObject({ type: z.literal("object"), properties: z.record(z.string(), z.unknown()), required: z.array(z.string()).optional() }).default(() => ({ type: "object" as const, properties: {} })),
  outputRefs: z.record(z.string(), z.object({ sourceNodeId: z.string(), path: z.string() })).default({}),
});
const Resource = z.looseObject({ id: z.string(), name: z.string(), entityType: z.string() });
const Filter = z.record(z.string(), z.unknown());
const Field = Resource.extend({ dataType: z.string(), hidden: z.boolean() });
const Audience = Resource.extend({ filter: Filter, description: z.string().nullable(), createdAt: z.string(), updatedAt: z.string() });
const FunctionApproval = z.object({ id: z.string(), workflowId: z.string(), nodeGroupId: z.string(), functionId: z.string().optional(), decidedAt: z.string().optional() });
const State = z.object({
  workspace: z.enum(["empty", "seeded", REALISTIC, COMPANY_OWNERS]).default("empty"),
  seq: z.number().default(0), edgeSeq: z.number().default(0), workflows: z.record(z.string(), Workflow).default({}), runs: z.record(z.string(), Run).default({}),
  fields: z.array(Field.nullable()).default([]), audiences: z.array(Audience.nullable()).default([]),
  functionApprovals: z.record(z.string(), FunctionApproval).default({}),
  claygents: z.record(z.string(), Claygent).default({}),
  routines: z.record(z.string(), z.object({ id: z.string(), type: z.literal("workflow"), name: z.string(), description: z.string().nullable() })).default({}),
  // Sequences a test puts in the workspace: the twin only reads them, and pauses them as Clay does with a workflow's last trigger.
  sequences: z.record(z.string(), z.object({ id: z.string(), name: z.string(), status: z.string() })).default({}),
  searches: z.record(z.string(), z.object({ sourceType: z.enum(["people", "companies"]), returned: z.number() })).default({}),
  searchResultsUsed: z.number().default(0),
  // Audience CSV exports (Clay CLI 1.32 audiences export start / get).
  exports: z.record(z.string(), z.object({ segmentId: z.string(), fields: z.array(z.string()), total: z.number(), createdAt: z.string() })).default({}),
  // Exports of a workflow's runs (Clay CLI 1.39 workflows runs export start / get / cancel).
  runExports: z.record(z.string(), RunExport).default({}),
  clock: z.number().default(0),
  // A function, not a value: zod shallow-clones a default object, so one shared value would share its nested maps
  // across every fresh state in the process (a signal made under one factory would appear in the next).
  lifecycles: Lifecycles.default(emptyLifecycles),
});

const SEARCH_QUOTA = 1000;
type State = z.infer<typeof State>;
type Wf = z.infer<typeof Workflow>;
type NodeT = z.infer<typeof NodeRec>;

interface CatalogParam {
  name: string;
  required?: boolean;
  type?: string;
  /** A "grouped" parameter is a container: its elements are the inputs, each named `<container>|<field>`. */
  typeSettings?: { type?: string; elements?: CatalogParam[]; constant?: boolean; min?: number; max?: number; defaultValue?: unknown };
}
/** A definition as Clay gave it (fixtures/twin/recorded-handoff-actions.json). */
interface RecordedAction {
  packageId: string;
  actionKey: string;
  displayName: string;
  inputParameters: CatalogParam[];
  outputParameters: unknown[];
  dynamicParameters?: { parameterPath: string; type: string }[];
  requiredInputCombinations?: string[][];
}
interface CatalogAction extends RecordedAction {
  category?: string;
  creditsPerRun?: number;
  provider?: string;
  /** The connection type the action works through. */
  app?: string;
  /** Its definition is Clay's own, not the simulator's. */
  recorded?: boolean;
  /** The simulator's own action, and the real one Clay has in its place. */
  madeUpFor?: string;
}
interface CatalogFunction {
  id: string;
  name: string;
  inputSchema: { required?: string[] };
  [k: string]: unknown;
}
interface Catalog {
  actions: CatalogAction[];
  functions: CatalogFunction[];
  appAccounts: { app: string; [k: string]: unknown }[];
}

let catalogCache: Catalog | null = null;
/** The simulated workspace's catalog. A recorded action's definition is read from the recording, so the two can't drift. */
export function twinCatalog(): Catalog {
  if (catalogCache) return catalogCache;
  const read = (...path: string[]) => JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", ...path), "utf8"));
  const own = read("default", "catalog.json") as Catalog & { recorded: Record<string, Partial<CatalogAction>> };
  const { actions } = read("recorded-handoff-actions.json") as { actions: RecordedAction[] };
  const real = Object.entries(own.recorded).map(([key, extra]) => {
    const found = actions.find((a) => a.actionKey === key);
    if (!found) throw new Error(`The twin's catalog lists ${key} as recorded, but recorded-handoff-actions.json has no such action`);
    return { ...extra, ...found, recorded: true };
  });
  return (catalogCache = { ...own, actions: [...real, ...own.actions] });
}

/** What `actions list` and `actions search` say of an action. The simulator's stand-ins for a real one are left out. */
function listedActions(cat: Catalog) {
  return cat.actions.filter((a) => !a.madeUpFor).map((a) => ({
    actionKey: a.actionKey, actionPackageId: a.packageId, name: a.displayName, category: a.category, ...(a.provider ? { provider: a.provider } : {}),
    ...(a.app ? { appAccountType: a.app, availableAppAccounts: cat.appAccounts.filter((x) => x.app === a.app) } : {}),
  }));
}

/** What a reader of an action's schema can't take as Clay's own. */
function assumptionOf(a: CatalogAction): string | undefined {
  if (a.madeUpFor) return `This action is made up and does not exist in Clay. Clay has ${a.madeUpFor}: use that`;
  if (a.recorded && !a.outputParameters.length) return "Clay declares no output for this action. What a simulated run returns is the simulator's own shape, except that a lookup which finds nothing returns result null, as Clay's help says. Read the real paths from `runs steps` of a test in the client's workspace";
  return undefined;
}

/**
 * How a node binds a recorded action's inputs wrongly. A bare dynamic field, or any name the definition lacks, is
 * dropped at run time (`actions dynamic-fields --help`; mechanics reference, 2.4); an input marked `constant` takes a
 * literal value. Whether Clay's own validation says so is not recorded, so these are warnings.
 */
function boundWrongly(action: CatalogAction, mapping: Record<string, unknown>): { dropped: string[]; notLiteral: string[] } {
  const containers = action.inputParameters.filter((p) => p.type === "dynamic-fields").map((p) => p.name);
  const plain = action.inputParameters.filter((p) => p.type !== "dynamic-fields");
  return {
    dropped: Object.keys(mapping).filter((k) => !plain.some((p) => p.name === k) && !containers.some((c) => k.startsWith(`${c}|`) && k.length > c.length + 1)),
    notLiteral: plain.filter((p) => p.typeSettings?.constant && isObject(mapping[p.name]) && (mapping[p.name] as { type?: unknown }).type !== "static").map((p) => p.name),
  };
}
/** The range Clay's schema gives the limit of a lookup in Audiences, and what it returns without one. */
const lookupLimit = (action: CatalogAction) => action.inputParameters.find((p) => p.name === "limit")!.typeSettings!;
/** Why a lookup in Audiences can't take the limit a node sets, or null. That Clay's own validation refuses it is ASSUMED: the range and "constant" are recorded. */
function limitIssue(action: CatalogAction, mapping: Record<string, unknown>): string | null {
  if (action.actionKey !== AUDIENCE_LOOKUP.key || mapping.limit === undefined) return null;
  const { min = 1, max = Infinity } = lookupLimit(action);
  const set = mapping.limit as { type?: unknown; value?: unknown };
  if (!isObject(set) || set.type !== "static") return `takes its limit from a run, but ${action.actionKey} takes only a fixed number there`;
  return typeof set.value === "number" && Number.isInteger(set.value) && set.value >= min && set.value <= max ? null : `sets limit to ${JSON.stringify(set.value)}, but ${action.actionKey} takes a whole number from ${min} to ${max}`;
}
/** Why a lookup in Audiences doesn't say what it looks records up by, or null. The inputs are recorded; that Clay refuses a call without them is ASSUMED. */
function lookupFieldsIssue(action: CatalogAction, mapping: Record<string, unknown>): string | null {
  if (action.actionKey !== AUDIENCE_LOOKUP.key) return null;
  const set = mapping[AUDIENCE_LOOKUP.by];
  if (isObject(set) && set.type !== undefined && set.type !== "static") return null; // a run settles it
  return lookupByIssue(isObject(set) ? set.value : undefined, Object.keys(mapping));
}
/** Why a lookup in Audiences can't be limited to the saved audiences a node names, or null. The input is recorded; that Clay's own validation refuses a wrong one is ASSUMED. */
function audiencesIssue(action: CatalogAction, mapping: Record<string, unknown>, exists: (id: string) => boolean): string | null {
  if (action.actionKey !== AUDIENCE_LOOKUP.key) return null;
  const { ids, issue } = lookupAudiences(mapping);
  const missing = ids.find((id) => !exists(id));
  return issue ?? (missing === undefined ? null : `this workspace has no saved audience ${missing}`);
}
const dynamicContainer = (action: CatalogAction) => action.inputParameters.find((p) => p.type === "dynamic-fields")?.name;

/** The inputs a node can bind: a container's elements in place of the container (`workflows actions schema --help`). */
function bindable(params: CatalogParam[]): CatalogParam[] {
  return params.flatMap((p) => (p.type === "grouped" ? bindable(p.typeSettings?.elements ?? []) : [p]));
}

/** Clay's Audiences writes. Only upsert's inputs are recorded (fixtures/twin/recorded-action-shapes.json). */
const AUDIENCE_WRITE = /^(?:upsert|update)-audiences-record$/;
const UNRECORDED_ACTION = "update-audiences-record";
const unrecordedAction = `${UNRECORDED_ACTION}: its inputs are not recorded. Use upsert-audiences-record, whose schema is`;

/**
 * What a Write to Audiences node maps wrongly (mechanics reference, 4.2 and the worked example): the record is matched by
 * `lookupFields|<field>`, the values are `recordFields|<field>`, and every field a selected* list names needs its binding.
 */
function audienceWriteIssues(action: CatalogAction | undefined, mapping: Record<string, unknown>): string[] {
  const out: string[] = [];
  const params = action?.inputParameters ?? [];
  const known = new Set(bindable(params).map((p) => p.name));
  const groups = params.filter((p) => p.type === "grouped").map((p) => p.name);
  for (const key of Object.keys(mapping)) {
    if (key === "match_key") out.push('maps "match_key", an input Clay does not have: list the field to match on in lookupFields|selectedLookupFields and bind it as lookupFields|<field>');
    else if (action && !known.has(key) && !groups.some((g) => key.startsWith(`${g}|`) && key.length > g.length + 1)) out.push(`maps "${key}", which is not an input of ${action.actionKey} (inputs: ${[...known].join(", ")})`);
  }
  if (!action) return out;
  const fixed = (key: string) => {
    const m = mapping[key] as { type?: unknown; value?: unknown } | undefined;
    return m?.type === "static" ? m.value : undefined;
  };
  const entity = fixed("entityType");
  if (mapping.entityType !== undefined && entity !== "ACCOUNT" && entity !== "CONTACT") out.push('needs entityType as the static value "ACCOUNT" or "CONTACT"');
  for (const [group, selected] of [["lookupFields", "selectedLookupFields"], ["recordFields", "selectedRecordFields"]] as const) {
    const ids = fixed(`${group}|${selected}`);
    if (mapping[`${group}|${selected}`] === undefined) continue;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) out.push(`needs ${group}|${selected} as a static list of field ids`);
    else for (const id of ids) if (!Object.hasOwn(mapping, `${group}|${id}`)) out.push(`selects "${id}" in ${group}|${selected} without binding ${group}|${id}`);
  }
  return out;
}

function toolOf(n: NodeT): { toolType?: string; actionKey?: string; actionPackageId?: string; tableId?: string; inputMappingConfig?: Record<string, unknown> } | null {
  const tools = (n as Record<string, unknown>).tools;
  return Array.isArray(tools) && tools.length === 1 ? (tools[0] as never) : null;
}

export interface TwinResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const DEFAULT_WS = { id: DEFAULT_WORKSPACE, name: "Demo Workspace (twin)" } as const;
interface TwinWorkspace { id: string; name: string }
/** The workspace the current call's login resolves to; `ok` stamps it on every response. */
let activeWorkspace: TwinWorkspace = { ...DEFAULT_WS };
/** The Clay CLI version the call in progress is answered as (ClayTwin's cliVersion). */
let activeCliVersion: string = PINNED_CLAY_VERSION;
/** The message Clay gives a flag value it refuses, with the placeholder the active version's help declares. */
function invalidOption(command: string, flag: string, value: string, why: string): string {
  return invalidOptionOf(command, flag, value, why, activeCliVersion);
}
/** Whether the active version is at least major.minor. */
function atLeast(major: number, minor: number): boolean {
  const [a, b] = activeCliVersion.split(".").map(Number) as [number, number];
  return a > major || (a === major && b >= minor);
}
const commandSets = new Map<string, ReadonlySet<string>>();
/** The commands a version has: the pinned catalog plus what that version's recording declares. */
function commandsOf(version: string): ReadonlySet<string> {
  let set = commandSets.get(version);
  if (!set) commandSets.set(version, (set = new Set([...pinnedCatalog.commands, ...Object.keys(recordedCommands(version))])));
  return set;
}
const Workspaces = z.record(z.string(), z.object({ id: z.string(), name: z.string() }));
/** Every step a simulated run executed that would have sent or written outside Clay, one JSON line each. No file: none did. */
export const outsideCallsPath = (root: string) => join(twinDir(root), "outside-calls.jsonl");
const workspacesPath = (root: string) => join(twinDir(root), "workspaces.json");
const ok = (v: unknown): TwinResult => ({ exitCode: 0, stdout: `${JSON.stringify({ ...(v as object), workspace: activeWorkspace })}\n`, stderr: "" });
const fail = (exitCode: number, code: string, message: string): TwinResult => ({ exitCode, stdout: "", stderr: `${JSON.stringify({ error: { code, message } })}\n` });

/** The rows of a csv_upload trigger's linked file. They are not the gold fixture's rows (test/helpers.ts). */
const CSV_ROWS = [
  { domain: "harborstack.io", name: "Harborstack", employees: 150, country: "US", industry: "Software Development" },
  { domain: "quillworks.com", name: "Quillworks", employees: 380, country: "US", industry: "Financial Services" },
  { domain: "tidepool.ai", name: "Tidepool", employees: 90, country: "CA", industry: "Software Development" },
  { domain: "marlowe.co.uk", name: "Marlowe", employees: 210, country: "GB", industry: "Software Development" },
  { domain: "oakridge-media.com", name: "Oakridge Media", employees: 25, country: "US", industry: "Marketing Services" },
  { domain: "lanternbay.io", name: "Lantern Bay", employees: 70, country: "US", industry: "Software Development" },
  { domain: "cobaltforge.com", name: "Cobalt Forge", employees: 310, country: "DE", industry: "Manufacturing" },
  { domain: "meridian-health.org", name: "Meridian Health", employees: 520, country: "US", industry: "Hospitals and Health Care" },
];

/** Trigger fields that take effect at publish and are not part of the graph: a change to them takes no snapshot. */
const SETTINGS_ONLY = ["scheduleConfig", "skipWhileRunsActive", "batchProcessing"];

/** Triggers that hold a test dataset (clay workflows test-data --help). Scheduled and Clay table triggers do not. */
/** Commands Clay CLI 1.32 added that the twin answers (scripts/twin-probes.ts TWIN_COMMANDS_1_32). */
const ADDED_IN_1_32 = new Set([
  "workflows get-outputs", "workflows set-outputs", "workflows upsert-outputs", "workflows usage", "sequences usage", "approvals tier get",
  "audiences records search", "audiences export start", "audiences export get", "sequences events export start", "sequences events export get",
]);
/** Commands answered only by a twin of a version whose recording declares them (fixtures/twin/clay-1.39.0.json). */
const RECORDED_ONLY = new Set([
  "workflows runs steps", "workflows runs entries", "workflows runs query reference", "workflows runs query run", "workflows code test",
  "workflows nodes create-account-agent", "workflows nodes upgrade-to-account-agent", "workflows graph format", "workflows groups add-nodes",
  "workflows sources list", "budgets list", "claygents list", "audiences records search-calls",
  ...RUN_EXPORT_COMMANDS,
]);
const STEP_STATUSES = ["pending", "active", "waiting", "paused", "completed", "failed"];
const ENTRY_STATUSES = ["succeeded", "failed", "pending", "in_progress"];
const DATASET_TRIGGERS = ["audience_segment", "audience_scheduled", "audience_signal", "csv_upload", "manual", "webhook", "action_source_scheduled"];

type DatasetRow = Pick<z.infer<typeof Row>, "origin" | "label" | "inputs" | "record">;

/**
 * The rows a trigger's own source holds from index `from`, with the origin live Clay gives them: search for Find
 * leads hits, csv for the linked file, record for audience members, ai for rows generated against a manual or
 * webhook input schema. Never "source", and never "manual": that is what a row added by value gets.
 * `members`: who is in the saved audience the trigger runs on; undefined for a trigger that runs on none.
 */
function sourceRows(t: z.infer<typeof Trigger>, from: number, count: number, members?: ReadonlySet<number>): { rows: DatasetRow[]; hasMore: boolean } {
  const label = (inputs: Record<string, unknown>) => String(Object.values(inputs).find((v) => typeof v === "string" || typeof v === "number") ?? "");
  const take = <T>(all: T[], make: (x: T) => DatasetRow) => ({ rows: all.slice(from, from + count).map(make), hasMore: from + count < all.length });
  const type = t.triggerType;
  if (type === "csv_upload") return take<Record<string, unknown>>(t.csvRows ?? CSV_ROWS, (inputs) => ({ origin: "csv", label: label(inputs), inputs }));
  if (type.startsWith("audience_")) {
    const entity: EntityType = t.settings.entityType === "CONTACT" ? "people" : "companies";
    return take(RECORDS[entity].filter((r) => !members || members.has(r.id)), (r) => ({ origin: "record", label: label(r.fields), inputs: { ...r.fields }, record: { id: r.id } }));
  }
  if (type === "action_source_scheduled") {
    const entity = ((t.settings.dataSource as { entityType?: string } | undefined)?.entityType === "people" ? "people" : "companies") as EntityType;
    return take(SEARCH_RECORDS[entity] as Record<string, unknown>[], (hit) => {
      const inputs = entity === "people" ? { name: hit.name, linkedin_url: hit.linkedin_url } : { name: hit.name, domain: hit.domain };
      return { origin: "search", label: label(inputs), inputs };
    });
  }
  const properties = Object.keys((t.settings.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? { domain: 0 });
  const rows = Array.from({ length: count }, (_, i) => {
    const inputs = Object.fromEntries(properties.map((key) => [key, `sample-${key}-${from + i + 1}.example`]));
    return { origin: "ai", label: label(inputs), inputs };
  });
  return { rows, hasMore: true };
}

/** A flag's value. A repeated flag keeps the last one, as commander (and Clay) does. */
function flag(args: string[], name: string): string | undefined {
  const key = `--${name}`;
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i]!;
    if (a === key) return args[i + 1];
    if (a.startsWith(`${key}=`)) return a.slice(key.length + 1);
  }
  return undefined;
}

function positionals(args: string[], pathLen: number): string[] {
  const out: string[] = [];
  for (let i = pathLen; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      if (!a.includes("=")) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function readInput(raw: string | undefined, cwd: string): unknown {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t);
  if (t === "-") return JSON.parse(readFileSync(0, "utf8"));
  const p = isAbsolute(t) ? t : resolve(cwd, t);
  return JSON.parse(readFileSync(p, "utf8"));
}

/** The saved audience a seeded workspace starts with. Its id has the shape of a live one (audseg_ and letters or digits). */
/** Whether a workspace starts with the saved audience and fields that were recorded. */
const isSeeded = (workspace: string): boolean => workspace === "seeded" || workspace === COMPANY_OWNERS;
const SEEDED_AUDIENCE_ID = "audseg_closedwon45d";
/** What it holds: every company, as it was recorded, or in the workspace of ORCHID-793 those with a won deal. */
const seededFilter = (workspace: string): object => (workspace === COMPANY_OWNERS ? SOURCE_FILTER : { type: "GroupOp", combinationMode: "And", items: [] });

function readFailure(raw: string, e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  return err.code === "ENOENT" ? `could not read ${raw} (ENOENT: no such file or directory, open '${raw}')` : `is not valid JSON (${err.message})`;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const received = (x: unknown) => (x === null ? "null" : Array.isArray(x) ? "array" : typeof x);

/**
 * Clay CLI 1.32's own check of `set-outputs` / `upsert-outputs --input`, before any request, in its words: an
 * outputSchema of type "object", outputRefs whose bindings carry a sourceNodeId and a path, and no other keys.
 */
function outputsInputProblem(input: unknown): string | null {
  const v = input as Record<string, unknown>;
  if (!isObject(v.outputSchema)) return `Invalid input: expected object, received ${received(v.outputSchema)}`;
  if (v.outputSchema.type !== "object") return 'Invalid input: expected "object"';
  if (!isObject(v.outputSchema.properties)) return `Invalid input: expected record, received ${received(v.outputSchema.properties)}`;
  if (!isObject(v.outputRefs)) return `Invalid input: expected record, received ${received(v.outputRefs)}`;
  for (const ref of Object.values(v.outputRefs)) {
    if (!isObject(ref)) return `Invalid input: expected object, received ${received(ref)}`;
    for (const k of ["sourceNodeId", "path"]) if (typeof ref[k] !== "string") return `Invalid input: expected string, received ${received(ref[k])}`;
  }
  const extra = Object.keys(v).find((k) => k !== "outputSchema" && k !== "outputRefs");
  return extra === undefined ? null : `Unrecognized key: "${extra}"`;
}

/** A node and every node its outgoing edges reach (what `nodes test --from-here` runs). */
function downstreamOf(wf: Wf, nodeId: string): NodeT[] {
  const edges = allEdges(wf);
  const reached = new Set([nodeId]);
  for (const id of reached) for (const e of edges) if (e.sourceNodeId === id) reached.add(e.targetNodeId);
  return wf.nodes.filter((n) => reached.has(n.id));
}

const resourceOptions = {
  "entity-type": { type: "string" }, name: { type: "string" }, description: { type: "string" }, "data-type": { type: "string" },
  filter: { type: "string" }, hidden: { type: "string" }, "include-system": { type: "boolean" },
} as const;
const resourceCommands: Record<string, string[]> = {
  "audiences list": ["entity-type"], "audiences get": [], "audiences archive": [],
  "audiences create": ["entity-type", "name", "description", "filter"], "audiences update": ["name", "description", "filter"],
  "audiences fields list": ["entity-type", "filter", "include-system"], "audiences fields create": ["entity-type", "name", "data-type"],
  "audiences fields update": ["entity-type", "hidden"], "audiences fields delete": ["entity-type"], "audiences fields segments": ["entity-type"],
};

/** A node as Clay reads it back: its stored fields plus `outgoingEdges`, which Clay derives from the other nodes' incoming edges. */
function nodeView(wf: Wf, n: NodeT): NodeT {
  const outgoingEdges = wf.nodes.flatMap((m) =>
    edgesOf(m).filter((e) => e.sourceNode === n.id).map(({ sourceNode: _s, ...e }) => ({ ...(e.id ? { id: e.id } : {}), targetNode: m.id, ...e })),
  );
  return { ...n, outgoingEdges } as NodeT;
}

const publishedTriggers = (wf: Wf) => (wf.publishedSnapshotId ? (wf.publishedGraphs[wf.publishedSnapshotId]?.triggers ?? []) : []);

/** Keep what a publish made live, as Clay's immutable version does. */
function keepPublished(wf: Wf): void {
  if (!wf.publishedSnapshotId) return;
  wf.publishedGraphs[wf.publishedSnapshotId] = structuredClone({ nodes: wf.nodes, triggers: wf.triggers.map((t) => ({ ...t, testRows: [] })) });
  if (!wf.versionLog.some((v) => v.id === wf.publishedSnapshotId)) wf.versionLog.unshift({ id: wf.publishedSnapshotId, number: wf.versions, publishedAt: new Date().toISOString() });
}

/** Clay's trigger lists leave out which signal a trigger listens to (clay workflows triggers list --help); `triggers get` has it. */
const listedSettings = ({ signalId: _signalId, ...settings }: Record<string, unknown>) => settings;

/** Keeps the draft's graph under its latest snapshot, so `snapshots get` still shows it once the draft is edited: what a conversion was made from, and what it left. */
function keepLatest(wf: Wf): void {
  if (wf.snapshots[0]) wf.publishedGraphs[wf.snapshots[0].id] = structuredClone({ nodes: wf.nodes, triggers: wf.triggers.map((t) => ({ ...t, testRows: [] })) });
}

/** `triggers list --scope live`: published settings, draft-deleted triggers included, draft-only ones left out. */
function liveTriggers(wf: Wf): Array<z.infer<typeof Trigger> & { edited: boolean }> | null {
  if (!wf.publishedSnapshotId) return [];
  const kept = wf.publishedGraphs[wf.publishedSnapshotId];
  // What that version holds was never kept: the draft may differ, so there is no answer to give.
  if (!kept) return null;
  return kept.triggers.map((t) => {
    const draft = wf.triggers.find((x) => x.id === t.id);
    return { ...t, status: draft?.status ?? t.status, edited: !draft || JSON.stringify(draft.settings) !== JSON.stringify(t.settings) };
  });
}

function edgesOf(n: NodeT): z.infer<typeof Edge>[] {
  const e = (n as Record<string, unknown>).incomingEdges;
  return Array.isArray(e) ? (e as unknown[]).map((x) => Edge.parse(x)) : [];
}

function allEdges(wf: Wf): Array<{ id?: string; sourceNodeId: string; targetNodeId: string; routingCriteria?: string; isDefaultRoute?: boolean }> {
  return wf.nodes.flatMap((n) =>
    edgesOf(n).map((e) => ({
      ...(e.id ? { id: e.id } : {}),
      sourceNodeId: e.sourceNode,
      targetNodeId: n.id,
      routingCriteria: e.isDefaultRoute ? "default" : (e.ruleId ?? e.routeId ?? e.transitionId),
      isDefaultRoute: e.isDefaultRoute,
    })),
  );
}

/**
 * A graph as `workflows snapshots get` shows it. The node and edge fields are Clay's own (its help). ASSUMED: that
 * `nodeConfig` holds a step's settings under the names `graph get` uses, and that a default branch's handle is "default".
 */
function capturedGraph(wf: Wf) {
  const edges = allEdges(wf);
  return {
    nodes: wf.nodes.map(({ id, name, nodeType, tools, incomingEdges: _in, ...nodeConfig }) => ({
      id, name, description: null, nodeType, isInitial: !edges.some((e) => e.targetNodeId === id && wf.nodes.some((n) => n.id === e.sourceNodeId)), isTerminal: !edges.some((e) => e.sourceNodeId === id),
      tools: Array.isArray(tools) ? tools : [], position: { x: 0, y: 0 }, nodeConfig,
    })),
    edges: edges.map((e, i) => ({ id: e.id ?? `edge_${i}`, sourceNodeId: e.sourceNodeId, targetNodeId: e.targetNodeId, metadata: e.routingCriteria ? { conditionalSourceHandle: e.routingCriteria } : null })),
  };
}

interface Issue {
  code: string;
  message: string;
  nodeId?: string;
}

export function validateGraph(wf: Wf, audienceExists: (id: string) => boolean = () => true): { errors: Issue[]; warnings: Issue[] } {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const ids = new Set([...wf.nodes.map((n) => n.id), ...wf.triggers.map((t) => t.nodeId)]);
  const edges = allEdges(wf);
  if (!wf.triggers.length) errors.push({ code: "no_trigger", message: "Workflow has no trigger" });
  for (const t of wf.triggers) {
    if (!edges.some((e) => e.sourceNodeId === t.nodeId)) errors.push({ code: "unwired_trigger", message: `Trigger ${t.id} has no outgoing edge (rows fail with "Workflow has no initial node")`, nodeId: t.nodeId });
  }
  for (const e of edges) {
    if (!ids.has(e.sourceNodeId)) errors.push({ code: "dangling_edge", message: `Edge into ${e.targetNodeId} comes from unknown node ${e.sourceNodeId}`, nodeId: e.targetNodeId });
  }
  for (const n of wf.nodes) {
    const rec = n as Record<string, unknown>;
    if (n.nodeType === "tool" && !rec.message && !rec.repTask) {
      const tool = toolOf(n);
      if (!tool) errors.push({ code: "tool_not_configured", message: `Tool node "${n.name}" needs exactly one tools entry`, nodeId: n.id });
      else {
        const mapped = Object.keys(tool.inputMappingConfig ?? {});
        let required: string[] = [];
        if (tool.toolType === "clay_action") {
          const a = twinCatalog().actions.find((x) => x.actionKey === tool.actionKey && x.packageId === tool.actionPackageId);
          if (AUDIENCE_WRITE.test(tool.actionKey ?? "")) {
            for (const why of audienceWriteIssues(a, tool.inputMappingConfig ?? {})) errors.push({ code: "invalid_input_mapping", message: `Tool node "${n.name}" ${why}`, nodeId: n.id });
          }
          if (!a && tool.actionKey === UNRECORDED_ACTION) errors.push({ code: "twin_unsupported", message: `Tool node "${n.name}": simulated Clay does not model ${unrecordedAction}`, nodeId: n.id });
          else if (!a) errors.push({ code: "unknown_action", message: `Tool node "${n.name}" uses ${tool.actionPackageId}/${tool.actionKey}, which is not in the workspace catalog`, nodeId: n.id });
          else {
            required = bindable(a.inputParameters).filter((p) => p.required).map((p) => p.name);
            if (a.recorded) {
              const { dropped, notLiteral } = boundWrongly(a, tool.inputMappingConfig ?? {});
              const container = dynamicContainer(a);
              const limit = limitIssue(a, tool.inputMappingConfig ?? {});
              const by = lookupFieldsIssue(a, tool.inputMappingConfig ?? {});
              const audiences = audiencesIssue(a, tool.inputMappingConfig ?? {}, audienceExists);
              if (audiences) errors.push({ code: "invalid_input_mapping", message: `Tool node "${n.name}": ${audiences}`, nodeId: n.id });
              if (by) errors.push({ code: "invalid_input_mapping", message: `Tool node "${n.name}": ${by}`, nodeId: n.id });
              if (limit) errors.push({ code: "invalid_input_mapping", message: `Tool node "${n.name}" ${limit}`, nodeId: n.id });
              for (const key of dropped) warnings.push({ code: "input_dropped", message: `Tool node "${n.name}" maps "${key}", which is not an input of ${a.actionKey}: Clay drops it when the step runs${container ? `. Bind a field as ${container}|<field>` : ""}`, nodeId: n.id });
              for (const key of notLiteral.filter((k) => !limit || k !== "limit")) warnings.push({ code: "input_not_literal", message: `Tool node "${n.name}" maps "${key}" from another step, but ${a.actionKey} takes only a fixed value there`, nodeId: n.id });
            }
          }
        } else if (tool.toolType === "clay_function") {
          const fn = twinCatalog().functions.find((x) => x.id === tool.tableId);
          if (!fn) errors.push({ code: "unknown_function", message: `Tool node "${n.name}" calls function ${tool.tableId}, which does not exist`, nodeId: n.id });
          else required = fn.inputSchema.required ?? [];
        } else {
          // Clay's documentation: "before validate/test/publish, set exactly one tools entry", of one of these two types.
          // ASSUMED: that Clay's own validation refuses any other. Its answer to one isn't recorded.
          errors.push({ code: "tool_not_configured", message: `Tool node "${n.name}" ${toolTypeProblem(tool) ?? "has a tools entry of an unknown type"}`, nodeId: n.id });
        }
        for (const r of required) {
          if (!mapped.includes(r)) errors.push({ code: "missing_required_input", message: `Tool node "${n.name}" does not map required input "${r}" (tools[0].inputMappingConfig)`, nodeId: n.id });
        }
      }
    }
    if (n.nodeType === "agent" && !rec.agentPrompt && !rec.agentClaygentId) {
      errors.push({ code: "agent_no_prompt", message: `Agent node "${n.name}" has no prompt (send agentName and agentPrompt together)`, nodeId: n.id });
    }
    const unwired = accountIdIssue(n);
    if (unwired) errors.push(unwired);
    if (n.nodeType === "conditional") {
      const out = edges.filter((e) => e.sourceNodeId === n.id);
      // Rules may end the run instead when none of them matches (knowledge/synthesis/01 §2.8).
      const ends = n.conditionalMode === "rules" && (rec.rulesConditionalConfig as Record<string, unknown> | undefined)?.endRunOnNoMatch === true;
      if (!ends && !out.some((e) => e.isDefaultRoute)) {
        if (rec.defaultTargetNodeId) warnings.push({ code: "default_target_node_id", message: `Conditional "${n.name}" uses defaultTargetNodeId; runs fail with "no default route connected". Add an isDefaultRoute edge.`, nodeId: n.id });
        else errors.push({ code: "conditional_no_default_route", message: `Conditional "${n.name}" has no isDefaultRoute edge`, nodeId: n.id });
      }
    }
    if (!edgesOf(n).length) warnings.push({ code: "unreachable", message: `Node "${n.name}" has no incoming edge`, nodeId: n.id });
  }
  return { errors, warnings };
}

function mermaid(wf: Wf): string {
  const lines = ["flowchart TD"];
  const label = (s: string) => s.replace(/["[\]{}()]/g, "");
  for (const t of wf.triggers) lines.push(`  ${t.nodeId}(["${label(t.triggerType)}"])`);
  for (const n of wf.nodes) {
    const shape = n.nodeType === "conditional" ? [`{"`, `"}`] : n.nodeType === "code" ? [`[["`, `"]]`] : n.nodeType === "tool" ? [`("`, `")`] : [`["`, `"]`];
    lines.push(`  ${n.id}${shape[0]}${label(n.name)}${shape[1]}`);
  }
  for (const e of allEdges(wf)) lines.push(`  ${e.sourceNodeId} -->${e.routingCriteria ? `|${label(e.routingCriteria)}|` : ""} ${e.targetNodeId}`);
  return lines.join("\n");
}

function estimate(wf: Wf) {
  let data = 0;
  for (const n of wf.nodes) {
    const tool = n.nodeType === "tool" ? toolOf(n) : null;
    if (tool?.toolType === "clay_action") data += twinCatalog().actions.find((a) => a.actionKey === tool.actionKey)?.creditsPerRun ?? 2;
    else if (tool?.toolType === "clay_function") data += 1;
    if (n.nodeType === "agent") data += 1;
    if (n.nodeType === "conditional" && (n as Record<string, unknown>).conditionalMode === "agentic") data += 1;
  }
  return { data, action: wf.nodes.length, isEstimate: true, hasFanOut: wf.nodes.some((n) => ["repeat", "map", "fork"].includes(n.nodeType)) };
}

/** Workspace ids the factory's client.yaml files pin for a login other than `home` (resolved like clayConfigHome). */
function pinnedByOtherLogins(root: string, home: string): Set<string> {
  const dir = join(root, "clients");
  const ids = new Set<string>();
  if (!existsSync(dir)) return ids;
  for (const folder of readdirSync(dir)) {
    try {
      const c = parseYaml(readFileSync(join(dir, folder, "client.yaml"), "utf8")) as { clayWorkspaceId?: unknown; clayConfigHome?: unknown };
      if (typeof c?.clayWorkspaceId !== "string") continue;
      const raw = (typeof c.clayConfigHome === "string" ? c.clayConfigHome : ".clay").replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
      if (resolve(isAbsolute(raw) ? raw : join(dir, folder, raw)) !== home) ids.add(c.clayWorkspaceId);
    } catch {
      // no client.yaml, or unreadable: it pins nothing
    }
  }
  return ids;
}

/** Whether a scenario has its own recording of the workspace's tables, or of one table's columns: it answers instead. */
const recordedTables = (scenario: string | undefined, table?: string): boolean =>
  !!scenario && (table === undefined || /^t_[A-Za-z0-9]+$/.test(table)) &&
  existsSync(join(PACKAGE_ROOT, "fixtures", "twin", scenario, "clay", table === undefined ? "tables_list.json" : `tables_columns_get_${table}.json`));

export class ClayTwin {
  private rowFailures: FaultRule["rows"];
  /** What runs saved on the workspace's records, for the call in hand; `changed` once one of its runs saved something. */
  private saved: { records: SavedRecords; changed: boolean } = { records: { people: {}, companies: {} }, changed: false };
  constructor(
    private readonly root: string,
    private readonly options: { workspaceName?: string; configHome?: string; cliVersion?: string; /** Tests only: a machine without Python. */ python?: null } = {},
  ) {}

  /**
   * The workspace this login resolves to. Clay's workspace comes from the login (`CLAY_CONFIG_HOME`), not from
   * Greenware's pin: a registry keeps one id per home, so two clients on separate logins never share state, and
   * a copied client folder reusing another's login is caught by clayx's whoami-vs-pin check. The first workspace
   * for a home gets `ws_demo` (the single-workspace fixtures' id), later homes get `ws_demoN`. A direct call with
   * no login (the twin's own tests) uses the first registered workspace.
   */
  private workspace(): TwinWorkspace {
    // Key a login by its path relative to the factory, so copying a factory (or its clients/) keeps the mapping;
    // a config home outside the factory keeps its absolute path.
    const home = this.options.configHome ? resolve(this.options.configHome) : undefined;
    const rel = home ? relative(resolve(this.root), home) : "";
    const key = home ? (rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : home) : undefined;
    const path = workspacesPath(this.root);
    const registry = existsSync(path) ? readJson(path, Workspaces) : {};
    if (key && registry[key]) return registry[key];
    // A direct `ClayTwin(root)` call (the twin's own tests) registers under "default". The factory's first real
    // login adopts that workspace, so a test that mixes the two still sees one workspace.
    const placeholder = registry["default"];
    if (key && placeholder && Object.keys(registry).length === 1) {
      registry[key] = placeholder;
      delete registry["default"];
      writeJson(path, registry);
      return placeholder;
    }
    if (!key) {
      const first = Object.values(registry)[0];
      if (first) return first;
    }
    // A new login never takes an id another client's client.yaml already pins (a first client pinned to ws_demo by
    // hand, before its login ever called the twin): one workspace belongs to one client (ORCHID-243).
    const used = new Set([...Object.values(registry).map((w) => w.id), ...(home ? pinnedByOtherLogins(this.root, home) : [])]);
    let id = "";
    for (let n = 1; !id; n++) {
      const candidate = n === 1 ? DEFAULT_WS.id : `${DEFAULT_WS.id}${n}`;
      if (!used.has(candidate)) id = candidate;
    }
    registry[key ?? "default"] = { id, name: DEFAULT_WS.name };
    writeJson(path, registry);
    return registry[key ?? "default"]!;
  }

  private statePath(): string {
    return statePath(this.root, activeWorkspace.id);
  }

  /** A new twin state starts empty unless GW_TWIN_WORKSPACE is seeded, realistic or company-owners; a saved state keeps the workspace it began with. */
  private load(): State {
    if (existsSync(this.statePath())) return readJson(this.statePath(), State);
    const workspace = this.workspaceKind();
    return State.parse({ workspace, ...startingState(workspace) });
  }
  /** Which workspace this login's calls answer from, without reading the rest of its state. */
  private workspaceKind(): State["workspace"] {
    const wanted = wantedWorkspace(this.statePath());
    return (["seeded", REALISTIC, COMPANY_OWNERS] as const).find((w) => w === wanted) ?? "empty";
  }
  private save(s: State) {
    writeJson(this.statePath(), s);
    if (this.saved.changed) writeJson(savedRecordsPath(this.root, activeWorkspace.id), this.saved.records);
    this.saved.changed = false;
  }
  /** Clay re-creates a node's incoming edges on every create or update: same endpoints, new edge ids. */
  private recreateEdges(s: State, n: NodeT) {
    const e = (n as Record<string, unknown>).incomingEdges;
    if (!Array.isArray(e)) return;
    (n as Record<string, unknown>).incomingEdges = e.map((x) => {
      const { id: _old, ...edge } = x as Record<string, unknown>;
      s.edgeSeq += 1;
      return { id: `wfe_twin${s.edgeSeq}`, ...edge };
    });
  }
  private id(s: State, prefix: string) {
    s.seq += 1;
    return `${prefix}_twin${s.seq}`;
  }
  /** The rows a trigger's own source holds now: for one on a saved audience, the records its filter matches. */
  private sourceRows(s: State, t: z.infer<typeof Trigger>, from: number, count: number) {
    const audience = s.audiences.find((a) => a?.id === triggerAudience(t.settings));
    if (!audience) return sourceRows(t, from, count);
    try {
      return sourceRows(t, from, count, new Set(matchFilter(audience.entityType as EntityType, audience.filter, (e) => this.fieldTypes(s, e))));
    } catch (e) {
      if (e instanceof UnmodelledScope) throw new CodeUnavailable(`the audience this trigger runs on: ${e.message}`, "Add rows by record id instead (test-data add --rows)");
      throw e;
    }
  }
  /** The trigger whose test dataset a test-data command reads: --trigger, or the only trigger that has one. */
  private datasetTrigger(w: Wf, id: string | undefined): z.infer<typeof Trigger> | TwinResult {
    const candidates = w.triggers.filter((t) => DATASET_TRIGGERS.includes(t.triggerType));
    if (id !== undefined) {
      const trigger = w.triggers.find((t) => t.id === id);
      if (!trigger) return fail(6, "not_found", `No trigger ${id} on workflow ${w.id}`);
      if (!DATASET_TRIGGERS.includes(trigger.triggerType)) return fail(2, "validation_error", `Trigger ${id} (${trigger.triggerType}) has no test dataset`);
      return trigger;
    }
    if (candidates.length === 1) return candidates[0]!;
    const listed = candidates.map((t) => `${t.id} (${t.triggerType})`).join(", ");
    return fail(2, "validation_error", candidates.length ? `--trigger is required: workflow ${w.id} has ${candidates.length} triggers with a test dataset: ${listed}` : `Workflow ${w.id} has no trigger with a test dataset`);
  }

  /** Pausing a trigger pauses its unfinished runs, test runs aside, and with the last live trigger the sequences the workflow enrolls in. */
  private pauseWithTrigger(s: State, w: Wf, triggerId: string): void {
    for (const run of Object.values(s.runs)) {
      if (run.triggerId === triggerId && run.rowId === "live" && !this.runView(s, run).settled) s.runs[run.id] = { ...run, status: "paused", readyAt: undefined };
    }
    if (liveTriggers(w)?.some((t) => t.status === "live") ?? true) return;
    const graph = JSON.stringify(w.publishedGraphs[w.publishedSnapshotId ?? ""]?.nodes ?? []);
    for (const seq of Object.values(s.sequences)) if (seq.status === "active" && graph.includes(JSON.stringify(seq.id))) seq.status = "paused";
  }

  private snapshot(s: State, wf: Wf) {
    const edges = allEdges(wf);
    // A workflow with a group keeps them all: what a conversion was made from is looked up later.
    for (const old of wf.snapshots) if (old.id !== wf.publishedSnapshotId && !wf.groups.length && !wf.nodes.some((n) => n.nodeType === "subworkflow_call")) delete old.graph;
    wf.snapshots.unshift({
      id: this.id(s, "snap"),
      hash: sha256([JSON.stringify(wf.triggers.map(({ testRows, seeded, drawn, ...graph }) => graph)), JSON.stringify(wf.nodes), JSON.stringify(wf.groups)]).slice(0, 16),
      createdAt: new Date().toISOString(),
      nodeCount: wf.nodes.length,
      edgeCount: edges.length,
      graph: capturedGraph(wf),
    });
  }

  private resource(key: string, args: string[], cwd: string, flags: string[]): TwinResult | null {
    const unsupported = (why: string) => fail(80, "twin_unsupported", `Simulated Clay does not model ${why}`);
    const invalid = (why: string) => fail(2, "validation_error", why);
    let parsed;
    try {
      parsed = parseArgs({ args, options: resourceOptions, allowPositionals: true, tokens: true });
    } catch (e) {
      return unsupported(`${key} with those options: ${(e as Error).message}`);
    }
    const { values, positionals, tokens } = parsed;
    const used = tokens.flatMap(t => t.kind === "option" ? [t.name] : []);
    if (used.some(k => !flags.includes(k)) || new Set(used).size !== used.length) return unsupported(`${key} with those options`);
    const takesId = / (get|update|archive|delete|segments)$/.test(key);
    if (positionals.length !== Number(takesId)) return invalid(`${key} expects ${takesId ? "one ID" : "no positional arguments"}`);
    const entity = values["entity-type"];
    if (key === "audiences fields list" && entity === "deals") {
      const only = values.filter;
      if (only !== undefined && !/^id=[\w,-]+$/.test(only)) return unsupported(`field filter ${only}`);
      const ids = only?.slice(3).split(",");
      return ok({ data: DEAL_FIELDS.filter((f) => !ids || ids.includes(f.id)).map((f) => ({ ...f, entityType: "deals", isDefaultField: !f.id.startsWith("audf_") })) });
    }
    if (flags.includes("entity-type")) {
      if (entity === undefined) return invalid("required option '--entity-type <type>' not specified");
      if (entity !== "people" && entity !== "companies") return invalid("--entity-type must be one of: people, companies" + (key === "audiences fields list" ? ", deals." : "."));
    }
    const fieldCommand = key.startsWith("audiences fields ");
    const fixtureDir = join(PACKAGE_ROOT, "fixtures", "twin", "default", "clay");
    const s = this.load();
    const seeds = isSeeded(s.workspace) ? readJson(join(fixtureDir, fieldCommand ? "audiences_fields_list.json" : "audiences_list.json"), z.object({ stdout: z.object({ data: z.array(Resource) }) })).stdout.data : [];
    const commit = (v: unknown) => { this.save(s); return ok(v); };
    const [id] = positionals;
    const seed = seeds.find(r => r.id === id && (!entity || r.entityType === entity));
    const name = values.name;
    if (key.endsWith(" create") && name === undefined) return invalid("required option '--name <name>' not specified");
    if (key.endsWith(" create") && !name?.trim()) return invalid(invalidOption(key, "--name", name!, "--name must not be empty"));
    if (key === "audiences update" && !used.some((k) => ["name", "description", "filter"].includes(k))) return invalid("at least one of --name, --description, or --filter is required");
    if (key === "audiences fields update" && !used.some((k) => ["name", "description", "data-type", "hidden", "order"].includes(k))) {
      return invalid("at least one of --name, --description, --data-type, --hidden, or --order is required");
    }
    if (fieldCommand) {
      const fields = [...seeds, ...s.fields].filter(f => f !== null && f.entityType === entity);
      if (key === "audiences fields list") {
        const filter = values.filter;
        if (filter !== undefined && !/^id=[\w,-]+$/.test(filter)) return unsupported(`field filter ${filter}`);
        const ids = filter?.slice(3).split(",");
        return ok({ data: fields.filter(f => f && (values["include-system"] || !f.isSystemField) && (!ids || ids.includes(f.id))) });
      }
      if (key === "audiences fields create") {
        const dataType = values["data-type"] ?? "text";
        if (!["text", "number", "email", "url", "date", "boolean"].includes(dataType)) return invalid("--data-type must be one of: text, number, email, url, date, boolean.");
        let unique = name!;
        for (let n = 2; fields.some(f => f?.name === unique); n++) unique = `${name} (${n})`;
        const field = { id: `audf_twin_${s.fields.length || "new"}`, name: unique, entityType: entity!, dataType, hidden: false, fieldType: "scalar", description: "", isDefaultField: false, isSystemField: false, createdAt: new Date().toISOString() };
        s.fields.push(field);
        return commit(field);
      }
      if (seed) return unsupported("changing a recorded field");
      const index = s.fields.findIndex(f => f && f.id === id && f.entityType === entity);
      const field = s.fields[index];
      if (key === "audiences fields segments") {
        const referenced = (a: { filter?: unknown } | null) => a && JSON.stringify(a.filter).includes(JSON.stringify(id));
        return ok({ data: s.audiences.filter(a => a && a.entityType === entity && referenced(a)).map(a => ({ id: a!.id, name: a!.name })) });
      }
      if (key === "audiences fields delete") {
        if (!field) return ok({ ok: true });
        if (s.audiences.some(a => a && a.entityType === entity && JSON.stringify(a.filter).includes(JSON.stringify(field.id)))) return unsupported("deleting a field referenced by a saved filter");
        s.fields[index] = null;
        return commit({ ok: true });
      }
      if (values.hidden !== "true" && values.hidden !== "false") return unsupported("field updates other than --hidden true|false");
      if (!field) return fail(6, "not_found", `No ${entity} field with id ${id}`);
      field.hidden = values.hidden === "true";
      return commit({ ok: true });
    }
    if (key === "audiences list") {
      const data = [...seeds, ...s.audiences.flatMap(a => a ? [{ id: a.id, name: a.name, entityType: a.entityType, description: a.description, createdAt: a.createdAt, updatedAt: a.updatedAt }] : [])].filter(a => a.entityType === entity);
      if (data.length > 50) return unsupported("paginated audience inventory");
      return ok({ data });
    }
    if (seed) {
      if (key !== "audiences get") return unsupported("changing a recorded audience");
      const get = readJson(join(fixtureDir, "audiences_get.json"), z.object({ stdout: Resource })).stdout;
      return get.id === id ? ok(s.workspace === COMPANY_OWNERS ? { ...get, filter: SOURCE_FILTER } : get) : unsupported(`reading the filter of recorded audience ${id}`);
    }
    const index = s.audiences.findIndex(a => a?.id === id);
    const audience = s.audiences[index];
    if (key === "audiences archive") {
      if (!audience) return ok({ ok: true });
      s.audiences[index] = null;
      return commit({ ok: true });
    }
    if (takesId && !audience) return fail(6, "not_found", `No audience with id ${id}`);
    if (key === "audiences get") return ok(audience);
    let filter = audience?.filter;
    if (values.filter !== undefined) {
      try {
        filter = Filter.parse(readInput(values.filter, cwd));
        assertFilter(filter);
      } catch (e) { return invalid(e instanceof InvalidScope ? `--filter: ${e.message}` : "--filter must contain a JSON object"); }
      const saved = (audience?.entityType ?? entity) as EntityType;
      try {
        matchFilter(saved, filter, (e) => this.fieldTypes(s, e));
      } catch (e) {
        // A filter the twin can't evaluate is refused now, with what counting it would say, not first at Gate A's count.
        if (e instanceof InvalidScope) return invalid(`--filter: ${e.message}`);
        if (e instanceof UnmodelledScope) return unsupported(e.message);
        throw e;
      }
    }
    if (!filter) return invalid("--filter is required");
    const now = new Date().toISOString();
    if (audience) {
      Object.assign(audience, { name: name ?? audience.name, description: values.description ?? audience.description, filter, updatedAt: now });
      return commit(audience);
    }
    const created = { id: `audseg_twin${s.audiences.length + 1}`, name: name!, entityType: entity!, description: values.description ?? null, filter, createdAt: now, updatedAt: now };
    s.audiences.push(created);
    return commit(created);
  }

  /** The fields this workspace defines on an entity: the seeded ones and those created since. */
  private fieldTypes(s: State, entity: EntityType): FieldTypes {
    return new Map(this.fieldsHeld(s, entity).map((f) => [f.id, String(f.dataType)]));
  }
  private fieldsHeld(s: State, entity: EntityType): z.infer<typeof Resource>[] {
    const recorded = join(PACKAGE_ROOT, "fixtures", "twin", "default", "clay", "audiences_fields_list.json");
    const seeds = isSeeded(s.workspace) ? readJson(recorded, z.object({ stdout: z.object({ data: z.array(Resource) }) })).stdout.data : [];
    return [...seeds, ...s.fields].flatMap((f) => (f && f.entityType === entity ? [f] : []));
  }

  /** `audiences fields list-values`, counted over the twin's stored records. */
  private listValues(args: string[], fieldId: string | undefined): TwinResult {
    const invalid = (why: string) => fail(2, "validation_error", why);
    const entity = flag(args, "entity-type");
    if (entity === undefined) return invalid("required option '--entity-type <type>' not specified");
    if (entity !== "people" && entity !== "companies" && entity !== "deals") return invalid("--entity-type must be one of: people, companies, deals.");
    const rawLimit = flag(args, "limit");
    if (rawLimit !== undefined && !(/^\d+$/.test(rawLimit) && Number(rawLimit) >= 1 && Number(rawLimit) <= 24_999)) return invalid("--limit must be between 1 and 24999");
    try {
      return ok(fieldValues(entity, fieldId ?? "", Number(rawLimit ?? 50), (e) => this.fieldTypes(this.load(), e)));
    } catch (e) {
      if (e instanceof InvalidScope) return invalid(e.message);
      if (e instanceof UnmodelledScope) return fail(80, "twin_unsupported", "Simulated Clay does not model " + e.message);
      throw e;
    }
  }

  /** `audiences records search-calls`: companies by the stored calls whose summaries share words with the question. */
  private searchCalls(parsed: ParsedArgs): TwinResult {
    const key = "audiences records search-calls";
    const invalid = (why: string) => fail(2, "validation_error", why);
    const text = (name: string) => parsed.flags.get(name) as string | undefined;
    const query = text("--query");
    if (query === undefined) return invalid("required option '--query <text>' not specified");
    if (!query.trim()) return invalid(invalidOption(key, "--query", query, "--query must not be empty"));
    if (query.length > 2000) return invalid("--query must be at most 2000 characters");
    const limit = text("--limit") ?? "25";
    const offset = text("--offset") ?? "0";
    if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return invalid(invalidOption(key, "--limit", limit, "--limit must be between 1 and 100"));
    if (!/^\d+$/.test(offset)) return invalid(invalidOption(key, "--offset", offset, "--offset must be 0 or more"));
    let ids = searchCalls(query);
    const audienceId = text("--audience-id");
    if (audienceId !== undefined) {
      const s = this.load();
      const audience = s.audiences.find((a) => a?.id === audienceId);
      if (!audience && !(isSeeded(s.workspace) && audienceId === SEEDED_AUDIENCE_ID)) return fail(6, "not_found", "No audience with id " + audienceId);
      if (audience && audience.entityType !== "companies") return invalid("--audience-id must be a companies audience");
      try {
        const members = matchFilter("companies", audience?.filter ?? seededFilter(s.workspace), (e) => this.fieldTypes(s, e));
        ids = ids.filter((id) => members.includes(id));
      } catch (e) {
        if (e instanceof UnmodelledScope) return fail(80, "twin_unsupported", "Simulated Clay does not model " + e.message);
        throw e;
      }
    }
    const page = ids.slice(Number(offset), Number(offset) + Number(limit));
    return ok({ data: page.map((id) => ({ recordId: id, fields: RECORDS.companies.find((r) => r.id === id)!.fields })), totalMatched: ids.length });
  }

  /** audiences records search-count | search-ids | get: counted and paged over the twin's records, by the query, saved audience or filter given. */
  private records(key: string, parsed: ParsedArgs, cwd: string): TwinResult {
    const invalid = (why: string) => fail(2, "validation_error", why);
    const flagOf = (name: string) => parsed.flags.get("--" + name) as string | undefined;
    const entityFlag = flagOf("entity-type");
    if (entityFlag !== undefined && !["people", "companies", "deals"].includes(entityFlag)) return invalid("--entity-type must be one of: people, companies, deals.");

    if (key === "audiences records get") {
      if (entityFlag === undefined) return invalid("required option '--entity-type <type>' not specified");
      const rawIds = flagOf("ids");
      if (rawIds === undefined) return invalid("required option '--ids <ids>' not specified");
      const ids = rawIds.split(",").map((x) => x.trim());
      if (ids.length > 100) return invalid(invalidOption(key, "--ids", rawIds, "--ids accepts at most 100 ids"));
      if (ids.some((x) => !/^\d+$/.test(x))) return invalid(invalidOption(key, "--ids", rawIds, "every id must be an integer"));
      const wanted = ids.map(Number);
      // A person's companies come in relatedRecords, in the shape real Clay gave on 2026-12-27. It is left out of companies
      // and deals, which its help allows and says does not mean there are none: what Clay gives there isn't recorded.
      const related = (r: { id: number; fields: Record<string, unknown> }) => (entityFlag === "people" ? { relatedRecords: { items: companiesOf(r as Parameters<typeof companiesOf>[0]).map((c) => ({ relationship: "company_role", entityType: "COMPANIES", recordId: c.id })), hasMore: false } } : {});
      const held = entityFlag === "deals" ? deals() : RECORDS[entityFlag as EntityType];
      return ok({ data: held.filter((r) => wanted.includes(r.id)).map((r) => ({ recordId: r.id, fields: r.fields, ...related(r) })) });
    }

    const query = flagOf("query");
    const audienceId = flagOf("audience-id");
    const rawFilter = flagOf("filter");
    const scopes = [["--query", query], ["--audience-id", audienceId], ["--filter", rawFilter]].filter(([, v]) => v !== undefined).map(([k]) => k!);
    if (scopes.length > 1) return invalid(scopes.includes("--query") ? "--query, --audience-id, and --filter are mutually exclusive" : "--audience-id and --filter are mutually exclusive");
    if (query !== undefined && entityFlag !== undefined) return invalid("--query and --entity-type are mutually exclusive; the query determines the entity");
    // Clay CLI 1.32 reads a saved audience's entity type from the audience itself.
    if (query === undefined && entityFlag === undefined && !(atLeast(1, 32) && audienceId !== undefined)) return invalid(atLeast(1, 32) ? "--entity-type is required without --query or --audience-id" : "--entity-type is required without --query");
    const limit = flagOf("limit");
    if (key === "audiences records search-ids" && limit !== undefined) {
      if (!/^\d+$/.test(limit) || Number(limit) < 1) return invalid(invalidOption(key, "--limit", limit, "--limit must be a positive integer"));
      if (Number(limit) > 10000) return invalid(invalidOption(key, "--limit", limit, "--limit must be less than or equal to 10000"));
    }
    let filter: unknown;
    if (rawFilter !== undefined) {
      try {
        filter = readInput(rawFilter, cwd);
      } catch (e) {
        return invalid("--filter: " + readFailure(rawFilter, e));
      }
      try {
        assertFilter(filter);
      } catch (e) {
        return invalid("--filter is not a valid filter AST: " + (e as Error).message);
      }
    }
    const s = this.load();
    if (entityFlag === "deals") {
      const items = (filter as { items?: unknown[] } | undefined)?.items;
      if (audienceId !== undefined || (filter !== undefined && !(Array.isArray(items) && items.length === 0))) {
        return invalid("--entity-type deals takes no --audience-id and no --filter with conditions; filter deals with --query and the opportunities root");
      }
    }

    let ids: number[];
    try {
      if (query !== undefined) {
        const found = runQuery(query, (entity) => this.fieldTypes(s, entity));
        if (found.entity === "activities" && key !== "audiences records search-count") throw new UnmodelledScope("the ids of activities (it counts them with search-count)");
        ids = found.ids;
      }
      else if (entityFlag === "deals") ids = deals().map((d) => d.id);
      else if (audienceId !== undefined) {
        const audience = s.audiences.find((a) => a?.id === audienceId);
        const seeded = isSeeded(s.workspace) && audienceId === SEEDED_AUDIENCE_ID;
        if (!audience && !seeded) return fail(6, "not_found", "No audience with id " + audienceId);
        const saved = (audience?.entityType ?? "companies") as EntityType;
        ids = matchFilter(saved, audience?.filter ?? seededFilter(s.workspace), (e) => this.fieldTypes(s, e));
      } else ids = filter === undefined ? RECORDS[entityFlag as EntityType].map((r) => r.id) : matchFilter(entityFlag as EntityType, filter, (e) => this.fieldTypes(s, e));
    } catch (e) {
      if (e instanceof UnmodelledScope) return fail(80, "twin_unsupported", "Simulated Clay does not model " + e.message);
      if (e instanceof InvalidScope) return invalid((isParseError(e) ? "" : query !== undefined ? "--query: " : "--filter: ") + e.message);
      throw e;
    }
    if (parsed.flags.has("--archived")) ids = [];
    if (key === "audiences records search-count") return ok({ count: ids.length });
    const start = Number(flagOf("cursor") ?? 0);
    const size = Number(limit ?? 50);
    const next = start + size < ids.length ? String(start + size) : undefined;
    return ok({ data: ids.slice(start, start + size), ...(next ? { cursor: next } : {}) });
  }

  /**
   * `audiences records search` (Clay CLI 1.32): an Audiences DSL query's rows (a recordId and string-or-null fields,
   * 300 to a page, a DSL limit capping the total) or its count. Grouping and ordering are beyond the twin (exit 80).
   */
  private recordsSearch(parsed: ParsedArgs): TwinResult {
    const invalid = (why: string) => fail(2, "validation_error", why);
    const query = parsed.flags.get("--query");
    if (query === undefined) return invalid("required option '--query <dsl>' not specified");
    if (query === "" || query === true) return invalid("Too small: expected string to have >=1 characters");
    if (/\b(?:group|order)\s+by\b/i.test(query)) return fail(80, "twin_unsupported", "Simulated Clay does not model group by or order by in an Audiences query");
    const s = this.load();
    let result: ReturnType<typeof runQuery>;
    try {
      result = runQuery(query, (entity) => this.fieldTypes(s, entity));
    } catch (e) {
      if (e instanceof UnmodelledScope) return fail(80, "twin_unsupported", "Simulated Clay does not model " + e.message);
      if (e instanceof InvalidScope) return invalid((isParseError(e) ? "" : "--query: ") + e.message);
      throw e;
    }
    const limit = /\slimit\s+(\d+)\s*$/i.exec(query)?.[1];
    const ids = limit === undefined ? result.ids : result.ids.slice(0, Number(limit));
    if (/^\s*count\b/i.test(query)) return ok({ data: [{ count: ids.length }], cursor: null });
    const { entity } = result;
    if (entity === "activities") return fail(80, "twin_unsupported", "Simulated Clay does not model activity rows in records search");
    if (entity === "deals") return fail(80, "twin_unsupported", "Simulated Clay does not model deal rows in records search; use search-ids with the same query, then records get --entity-type deals");
    const cursor = parsed.flags.get("--cursor");
    const start = typeof cursor === "string" ? Number(cursor) : 0;
    if (!Number.isInteger(start) || start < 0) return invalid("--cursor is not a cursor from this query");
    const page = ids.slice(start, start + 300).map((id) => RECORDS[entity].find((r) => r.id === id)!);
    return ok({
      data: page.map((r) => ({ recordId: r.id, fields: Object.fromEntries(Object.entries(r.fields).map(([k, v]) => [k, v === null ? null : String(v)])) })),
      cursor: start + 300 < ids.length ? String(start + 300) : null,
    });
  }

  /**
   * `audiences export start` / `get` (Clay CLI 1.32): a CSV export of a saved audience. The twin's export finishes
   * at once, with every record the audience's filter matches; its download URL points nowhere real.
   */
  private audienceExport(key: string, parsed: ParsedArgs): TwinResult {
    const tooSmall = () => fail(2, "validation_error", "Too small: expected string to have >=1 characters");
    const s = this.load();
    const id = parsed.positionals[0] ?? "";
    if (key === "audiences export get") {
      if (!id) return tooSmall();
      const job = Object.hasOwn(s.exports, id) ? s.exports[id]! : undefined;
      if (!job) return fail(6, "not_found", `No export with id ${id}`);
      return ok({
        exportId: id, status: "finished", recordsExported: job.total, totalRecords: job.total,
        downloadUrl: `https://twin.clay.invalid/exports/${id}.csv`, expiresAt: new Date(Date.parse(job.createdAt) + 24 * 3600_000).toISOString(),
      });
    }
    const fields = parsed.flags.get("--fields");
    if (fields === undefined) return fail(2, "validation_error", "required option '--fields <id,...>' not specified");
    if (fields === "" || fields === true) return tooSmall();
    if (!id) return tooSmall();
    const seeded = isSeeded(s.workspace) && id === SEEDED_AUDIENCE_ID;
    const audience = s.audiences.find((a) => a?.id === id);
    if (!audience && !seeded) return fail(6, "not_found", `No audience with id ${id}`);
    const entity = (audience?.entityType ?? "companies") as EntityType;
    let total: number;
    try {
      total = matchFilter(entity, audience?.filter ?? seededFilter(s.workspace), (e) => this.fieldTypes(s, e)).length;
    } catch (e) {
      if (e instanceof InvalidScope) return fail(2, "validation_error", e.message);
      if (e instanceof UnmodelledScope) return fail(80, "twin_unsupported", "Simulated Clay does not model " + e.message);
      throw e;
    }
    const exportId = this.id(s, "ej");
    s.exports[exportId] = { segmentId: id, fields: fields.split(",").map((f) => f.trim()).filter(Boolean), total, createdAt: new Date().toISOString() };
    this.save(s);
    return ok({ exportId, status: "active" });
  }

  /**
   * Simulate a `clay` call. Returns null when the twin has no model of the command (caller falls back to fixtures).
   * Answers carry the workspace's name: the client's own (so a correctly named workspace passes the ownership
   * check), or GW_TWIN_WORKSPACE_NAME to play a workspace that belongs to someone else.
   */
  exec(args: string[], cwd: string, scenario = process.env.GW_SCENARIO): TwinResult | null {
    this.cutOff = false;
    const r = this.answer(args, cwd, scenario);
    return r && this.cutOff ? { ...r, stdout: r.stdout.slice(0, Math.floor(r.stdout.length / 2)) } : r;
  }
  /** Only half of this call's answer arrives (the fault `cut_off`). */
  private cutOff = false;

  private answer(args: string[], cwd: string, scenario: string | undefined): TwinResult | null {
    // Help never resolves a workspace or touches state; clayx answers it from the command list.
    if (args.includes("--help") || args.includes("-h") || args[0] === "help") return null;
    let ws: TwinWorkspace | undefined;
    const result = this.inWorkspace((entered) => {
      ws = entered;
      try {
        return this.guarded(args, cwd, scenario);
      } catch (e) {
        if (!(e instanceof CodeUnavailable)) throw e;
        // The same answer as any command the twin has no model of (clayx), and nothing was saved.
        return { exitCode: 80, stdout: "", stderr: `${JSON.stringify({ error: { code: "twin_unsupported", message: `Simulated Clay does not model ${e.message}`, retryable: false, hint: e.hint } })}\n` };
      }
    });
    const name = process.env.GW_TWIN_WORKSPACE_NAME ?? this.options.workspaceName;
    if (!result || result.exitCode !== 0 || !result.stdout || !name || !ws) return result;
    const json = JSON.parse(result.stdout) as { workspace?: unknown };
    if (!json.workspace) return result;
    return { ...result, stdout: `${JSON.stringify({ ...json, workspace: { id: ws.id, name } })}\n` };
  }

  /** Runs under the store lock, so concurrent gw processes see one call at a time, in this login's workspace with what its runs saved. */
  private inWorkspace<T>(act: (ws: TwinWorkspace) => T): T {
    return withTwinLock(twinLockPath(this.root), () => {
      const ws = this.workspace();
      const previous = activeWorkspace;
      const previousVersion = activeCliVersion;
      activeWorkspace = ws;
      activeCliVersion = this.options.cliVersion ?? PINNED_CLAY_VERSION;
      let leaveWorld = () => {};
      try {
        this.saved = { records: readSavedRecords(this.root, ws.id), changed: false };
        leaveWorld = enterWorld(withSaved(this.saved.records, worldOf(this.workspaceKind())));
        return act(ws);
      } finally {
        leaveWorld();
        activeWorkspace = previous;
        activeCliVersion = previousVersion;
      }
    });
  }

  /**
   * What Clay does by itself when a published workflow's trigger fires: one run of the published version for each row the
   * trigger's source holds now. No `clay` command starts one, so a test of a second week calls this. Returns the runs' ids.
   */
  livePass(workflowId: string): string[] {
    return this.inWorkspace(() => {
      const s = this.load();
      const w = s.workflows[workflowId];
      const graph = w?.publishedSnapshotId ? w.publishedGraphs[w.publishedSnapshotId] : undefined;
      if (!w || !graph) throw new Error(`${workflowId} is not published on simulated Clay`);
      const live = { ...w, nodes: graph.nodes, triggers: graph.triggers };
      const ids: string[] = [];
      // A webhook or a manual trigger fires when somebody sends it something, never by itself.
      const firing = live.triggers.filter((t) => !["webhook", "manual"].includes(t.triggerType) && w.triggers.some((x) => x.id === t.id && x.status === "live"));
      for (const trigger of firing) {
        const inputs = this.sourceRows(s, trigger, 0, Infinity).rows.map((r) => triggerOutput(r, trigger.settings.entityType === "CONTACT" ? "people" : "companies"));
        const made = inputs.map(() => ({ id: this.id(s, "wfr"), workflowId, rowId: "live", snapshotId: w.publishedSnapshotId!, startedAt: new Date().toISOString(), status: "completed", dataCreditsUsed: 0, actionCreditsUsed: 0, triggerId: trigger.id }));
        const ran = runGraph(this.world(s, live, { spent: 0 }), inputs.map((x) => ({ outputs: { [trigger.nodeId]: x } })));
        for (const [i, run] of made.entries()) {
          s.runs[run.id] = run;
          this.recordRun(run, inputs[i]!, ran[i]!, { data: 0, action: 0 });
        }
        ids.push(...made.map((r) => r.id));
      }
      this.save(s);
      return ids;
    });
  }

  /** Injected faults (twin-faults.ts) and held approval requests wrap a call. */
  private guarded(args: string[], cwd: string, scenario: string | undefined): TwinResult | null {
    if (args.includes("--help") || args.includes("-h") || args[0] === "help") return null;
    const path = commandPath(args, commandsOf(activeCliVersion));
    const key = path.join(" ");
    const config = loadTwinConfig(this.root);
    const requestId = key.startsWith("approvals ") ? positionals(args, path.length)[0] : undefined;
    const held = requestId ? config.requests[requestId] : undefined;
    if (requestId && held) {
      if (key === "approvals get") {
        // Which parts of a held test live Clay shows isn't recorded, so a rule's `shows` picks (twin-faults.ts). The
        // --from-here marker's key is the twin's own; clayx accepts only the keys a single-node test carries.
        const least = held.shows === "least" || held.shows === "null";
        // As "least", with what it leaves out there as null.
        const blank = held.shows === "null";
        const typed = held.shows === "all" ? flag(held.args, "inputs") ?? flag(held.args, "input") : undefined;
        const shown = held.action === "workflows.nodes.test" ? {
            nodeId: positionals(held.args, 3)[1],
            ...(!least && flag(held.args, "source-run") ? { sourceRunId: flag(held.args, "source-run") } : {}),
            ...(!least && held.args.some((a) => a === "--from-here" || a.startsWith("--from-here=")) ? { fromHere: true } : {}),
            ...(typed !== undefined ? { inputs: readInput(typed, held.cwd) } : {}),
            ...(blank ? { sourceRunId: null, inputs: null } : {}),
          }
          : held.action === "workflows.test-data.run" ? { triggerId: flag(held.args, "trigger"), ...(blank ? { rowIds: null, startingNodeId: null } : least ? {} : { rowIds: flag(held.args, "rows")?.split(",").filter(Boolean) ?? [] }) }
          : {};
        const input = { workflowId: held.workflowId, input: shown };
        return ok({ id: requestId, action: held.action, input, decision: held.decision, result: held.result ?? null });
      }
      if (key === "approvals approve") {
        if (held.decision) return fail(2, "validation_error", "Approval request " + requestId + " is already " + held.decision);
        const done = this.dispatch(held.args, held.cwd, scenario);
        if (!done || done.exitCode !== 0) return done ?? fail(80, "twin_unsupported", "The held command is not modelled");
        held.decision = "approved";
        held.result = { status: 200, body: JSON.parse(done.stdout) };
        saveTwinConfig(this.root, config);
        return ok({ id: requestId, decision: "approved", result: held.result });
      }
    }
    const rule = nextFault(this.root, config, key, args);
    if (!rule) return this.dispatch(args, cwd, scenario);
    if (rule.kind === "delay") {
      sleepSync(rule.delayMs ?? 250);
      return this.dispatch(args, cwd, scenario);
    }
    if (rule.kind === "cut_off") {
      this.cutOff = true;
      return this.dispatch(args, cwd, scenario);
    }
    if (rule.kind === "failed_rows") {
      this.rowFailures = rule.rows ?? 1;
      try {
        return this.dispatch(args, cwd, scenario);
      } finally {
        this.rowFailures = undefined;
      }
    }
    const error = (exitCode: number, code: string, message: string, details?: object): TwinResult => ({ exitCode, stdout: "", stderr: JSON.stringify({ error: { code, message, ...(details ? { details } : {}) } }) + "\n" });
    if (rule.kind === "approval_required") {
      const id = "aar_twinfault" + ++config.seq;
      config.requests[id] = { args, cwd, action: path.join("."), workflowId: positionals(args, path.length)[0], ...(rule.shows ? { shows: rule.shows } : {}), decision: null };
      saveTwinConfig(this.root, config);
      return error(1, "approval_required", "Approval required for this action.", { actionApprovalRequestId: id });
    }
    if (rule.commit ?? rule.kind === "timeout") this.dispatch(args, cwd, scenario);
    const failure = faultError(rule, key);
    return error(failure.exitCode, failure.code, failure.message, rule.kind === "timeout" ? { retryable: false } : undefined);
  }

  private lifecycle(key: string, args: string[], pathLength: number, cwd: string): TwinResult {
    const s = this.load();
    const seeds = isSeeded(s.workspace) ? readJson(join(PACKAGE_ROOT, "fixtures", "twin", "default", "clay", "audiences_list.json"), z.object({ stdout: z.object({ data: z.array(Resource) }) })).stdout.data : [];
    return twinLifecycle(key, {
      life: s.lifecycles, args, pathLength, positionals: positionals(args, pathLength), flag: (name) => flag(args, name),
      readInput: (raw) => (raw === undefined ? undefined : readInput(raw, cwd)),
      ok, fail,
      seedSignals: readJson(join(PACKAGE_ROOT, "fixtures", "twin", "default", "clay", "signals_list.json"), z.object({ stdout: z.object({ data: z.array(z.looseObject({ id: z.string() })) }) })).stdout.data,
      workflowExists: (id) => !!id && Object.hasOwn(s.workflows, id),
      audienceExists: (id) => [...seeds, ...s.audiences].some((a) => a && a.id === id),
      now: () => new Date().toISOString(),
      save: () => this.save(s),
    });
  }

  /** When a run created now finishes, in clock ticks (each runs get or runs list read is one tick). */
  private timing(s: State): { queuedAt?: number; readyAt?: number } {
    const ticks = runTicks(loadTwinConfig(this.root));
    return ticks ? { queuedAt: s.clock, readyAt: s.clock + ticks } : {};
  }

  /**
   * Whether runs follow the graph here. Only in twin mode: a twin called on a live client's factory (some tests stand it
   * in for the `clay` binary) runs no step and none of the agent's code. twin-code.ts checks the mode again itself.
   */
  private followsGraph(): boolean {
    return loadFactory(this.root).config.clay === "twin";
  }
  private runRecordPath(runId: string): string {
    return join(twinDir(this.root), "runs", activeWorkspace.id, `${runId}.json`);
  }
  /** A run's recorded steps; undefined for one made before the twin recorded them. */
  private runRecord(runId: string): z.infer<typeof RunRecord> | undefined {
    return existsSync(this.runRecordPath(runId)) ? readJson(this.runRecordPath(runId), RunRecord) : undefined;
  }

  /** The steps a read of the run shows: none until it has finished, so a run stopped on the way shows no step it isn't charged for. */
  private stepsShown(s: State, run: z.infer<typeof Run>): z.infer<typeof Step>[] {
    const { settled, status } = this.runView(s, run);
    return settled && (status === "completed" || status === "failed") ? (this.runRecord(run.id)?.steps ?? []) : [];
  }

  /** A saved audience of this workspace by its ID: what it holds, and its filter. */
  private savedAudience(s: State, id: string): { entity: string; filter: unknown } | undefined {
    const audience = s.audiences.find((a) => a?.id === id);
    if (audience) return { entity: audience.entityType, filter: audience.filter };
    return isSeeded(s.workspace) && id === SEEDED_AUDIENCE_ID ? { entity: "companies", filter: seededFilter(s.workspace) } : undefined;
  }

  /** The graph and workspace a run executes in (twin-runs.ts). */
  private world(s: State, w: Wf, budget: CodeBudget): World {
    const cat = twinCatalog();
    return {
      root: this.root, budget, ...(this.options.python === null ? { python: null } : {}),
      nodes: w.nodes as Node[], triggerIds: w.triggers.map((t) => t.nodeId), declared: Object.fromEntries(w.triggers.map((t) => [t.nodeId, Object.keys(schemaOf(t.settings.inputSchema).properties)])), edges: (n) => edgesOf(n as NodeT), onNodeFailure: w.onNodeFailure,
      creditsOf: (n) => estimate({ ...w, nodes: [n as NodeT] }).data,
      action: (packageId, actionKey) => {
        const a = cat.actions.find((x) => x.packageId === packageId && x.actionKey === actionKey);
        return a && { ...a, ...(a.recorded ? { dropped: (inputs: Record<string, unknown>) => boundWrongly(a, inputs).dropped, container: dynamicContainer(a) } : {}) };
      },
      audience: (id) => {
        const found = this.savedAudience(s, id);
        return found && { entity: found.entity, members: () => new Set(matchFilter(found.entity as EntityType, found.filter, (e) => this.fieldTypes(s, e))) };
      },
      fieldNames: (entity) => new Map(this.fieldsHeld(s, entity).map((f) => [f.id, f.name])),
      tableFunction: (id) => cat.functions.find((f) => f.id === id && f.kind !== "workflow_function"),
      workflowFunction: (ref) => {
        const id = ref.replace(/^workflow:/, "");
        const draft = Object.hasOwn(s.workflows, id) ? s.workflows[id]! : undefined;
        if (draft) return { world: this.world(s, draft, budget), outputs: draft.outputRefs };
        const known = cat.functions.find((f) => f.id === id && f.kind === "workflow_function");
        return known && { outputSchema: known.outputSchema };
      },
      claygent: (id) => (Object.hasOwn(s.claygents, id) ? s.claygents[id] : undefined),
      fieldTypes: (entity) => {
        const types = new Map<string, string>();
        for (const r of RECORDS[entity]) for (const [k, v] of Object.entries(r.fields)) if (!types.has(k) || typeof v === "number") types.set(k, typeof v === "number" ? "number" : "text");
        return new Map([...types, ...this.fieldTypes(s, entity)]);
      },
      saveRecord: (entity, id, fields) => {
        this.saved.changed = true;
        return saveOnRecord(this.saved.records, entity, id, fields);
      },
      sent: (call) => appendFileSync(outsideCallsPath(this.root), `${JSON.stringify({ workflowId: w.id, ...call })}\n`),
    };
  }

  /**
   * Records what a run did, whether it failed on the way, and what it cost: the sum of its steps, in place of the
   * draft's estimate it was created with. A run given another cost than that estimate keeps it.
   */
  private recordRun(run: z.infer<typeof Run>, input: Record<string, unknown>, ran: Ran, estimated: { data: number; action: number }): void {
    writeJson(this.runRecordPath(run.id), { input, steps: ran.steps });
    if (run.dataCreditsUsed === estimated.data && run.actionCreditsUsed === estimated.action) {
      const cost = runCost(ran.steps);
      Object.assign(run, { dataCreditsUsed: cost.data, actionCreditsUsed: cost.action });
    }
    if (ran.error !== undefined) Object.assign(run, { status: "failed", error: ran.error });
  }

  /** What a read of the run shows at the current clock: pending, then running, then its recorded outcome. */
  private runView(s: State, run: z.infer<typeof Run>) {
    if (run.readyAt === undefined || s.clock >= run.readyAt) return { settled: true, status: run.status, error: run.error, data: run.dataCreditsUsed, action: run.actionCreditsUsed };
    return { settled: false, status: s.clock <= (run.queuedAt ?? 0) ? "pending" : "running", error: undefined, ...(loadTwinConfig(this.root).costWhileRunning ? { data: run.dataCreditsUsed, action: run.actionCreditsUsed } : { data: 0, action: 0 }) };
  }

  /**
   * A run as `workflows runs get` shows it at the current clock; `test-data run --wait` (Clay CLI 1.32) returns the
   * same. --nodes or --verbose list every node, --node-id one; otherwise only map, reduce and waterfall nodes.
   */
  private runResult(s: State, run: z.infer<typeof Run>, parsed: ParsedArgs) {
    const w = s.workflows[run.workflowId]!;
    const view = this.runView(s, run);
    const status = view.status;
    const failed = status === "failed";
    const detail = parsed.flags.has("--nodes") || parsed.flags.has("--verbose");
    const only = parsed.flags.get("--node-id");
    const steps = this.stepsShown(s, run);
    const nodes = steps.length ? nodeViews(run, steps, { detail, verbose: parsed.flags.has("--verbose"), ...(typeof only === "string" ? { only } : {}) }) : w.nodes
      .filter((n) => (typeof only === "string" ? n.id === only : detail || ["map", "reduce", "waterfall"].includes(n.nodeType)))
      .map((n) => ({ stepId: `wfrs_${run.id}_${n.id}`, nodeId: n.id, nodeName: n.name, nodeType: n.nodeType, status: status === "completed" ? "completed" : view.settled ? "skipped" : "pending", startedAt: run.startedAt ?? null, completedAt: run.startedAt ?? null }));
    return {
      runId: run.id,
      workflow: { id: w.id, name: w.name },
      status,
      startedAt: run.startedAt,
      duration: "4s",
      ...(failed ? { error: view.error } : {}),
      dataCreditsUsed: view.data,
      actionCreditsUsed: view.action,
      progress: steps.length ? progressOf(steps) : { completed: status === "completed" ? w.nodes.length : 0, active: 0, waiting: 0, failed: failed ? 1 : 0, pending: view.settled ? 0 : w.nodes.length, paused: 0, total: w.nodes.length, percentage: status === "completed" ? 100 : 0 },
      totalEntrySteps: steps.length ? steps.reduce((n, x) => n + (x.entries?.length ?? 0), 0) : 1,
      nodes,
    };
  }

  /** Runs the draft's graph for each new run of a trigger's rows and records what every step did. One that can't start keeps its failure. */
  private followGraph(s: State, w: Wf, trigger: z.infer<typeof Trigger>, runs: z.infer<typeof Run>[], estimated: { data: number; action: number }): void {
    if (!this.followsGraph()) return;
    // ASSUMED: a test-data run's batch id. Its form is recorded only for a CSV upload ("csv_upload:job_1").
    const batchId = `test_data:${runs[0]?.id ?? ""}`;
    // A row of an Audiences record holds the record, which Clay reads as it starts the run: the run gets what the record
    // says by then (`test-data run --help`: a record "no longer readable" starts none).
    const entity: EntityType = trigger.settings.entityType === "CONTACT" ? "people" : "companies";
    const inputs = new Map(trigger.testRows.map((r) => {
      const record = r.record && RECORDS[entity].find((x) => x.id === r.record!.id);
      return [r.id, triggerOutput(record ? { ...r, inputs: { ...record.fields } } : r, entity)];
    }));
    const input = (run: z.infer<typeof Run>) => inputs.get(run.rowId)!;
    for (const run of runs) Object.assign(run, { triggerId: trigger.id, batchId });
    const started = runs.filter((run) => run.status !== "failed");
    const ran = runGraph(this.world(s, w, { spent: 0 }), started.map((run) => ({ outputs: { [trigger.nodeId]: input(run) } })));
    for (const run of runs) this.recordRun(run, input(run), ran[started.indexOf(run)] ?? { steps: [], saves: [] }, estimated);
  }

  /** `workflows code test`: one call of a Python handler, with exit 0 whether or not it worked. */
  private codeTest(parsed: ParsedArgs, cwd: string): TwinResult {
    const bad = (why: string) => fail(2, "validation_error", why);
    if (!this.followsGraph()) return fail(80, "twin_unsupported", "Simulated Clay does not model running code for a client on live Clay");
    const text = (name: string) => parsed.flags.get(name) as string | undefined;
    const file = text("--file");
    if (file === undefined) return bad("required option '--file <path>' not specified");
    let code: string;
    try {
      code = readFileSync(file === "-" ? 0 : resolve(cwd, file), "utf8");
    } catch (e) {
      return bad(`--file: could not read ${file} (${(e as Error).message})`);
    }
    if (!code.trim()) return bad(`--file: ${file} is empty`);
    const read = (name: "--inputs" | "--output-schema") => {
      const raw = text(name);
      if (raw === undefined) return { value: undefined };
      try {
        const value = readInput(raw, cwd);
        return isObject(value) ? { value } : { why: `${name}: must be a JSON object` };
      } catch (e) {
        return { why: `${name}: ${readFailure(raw, e)}` };
      }
    };
    const inputs = read("--inputs");
    const schema = read("--output-schema");
    const why = inputs.why ?? schema.why;
    if (why) return bad(why);
    const [r] = runHandlers({ root: this.root, code, calls: [{ inputs: inputs.value ?? {} }], budget: { spent: 0 }, ...(this.options.python === null ? { python: null } : {}) });
    const error = r!.ok ? outputProblem(schema.value, r!.output) : r!.error;
    // ASSUMED: executionTime is in milliseconds; its help gives no unit.
    if (error) return ok({ isError: true, error: { success: false, error, ...(isObject(r!.output) ? { output: r!.output } : {}), ...(r!.stderr ? { stderr: r!.stderr } : {}), executionTime: r!.ms } });
    return ok({ success: true, output: r!.output, ...(r!.print ? { printOutput: r!.print } : {}), executionTime: r!.ms, ...(schema.value ? { outputSchemaValidated: true } : {}) });
  }

  /** One reading of the clock: advances it while any run is unfinished, or up to until (--wait). */
  private tick(s: State, until?: number) {
    if (!Object.values(s.runs).some((r) => r.readyAt !== undefined && r.readyAt > s.clock)) return;
    s.clock = until === undefined ? s.clock + 1 : Math.max(s.clock, until);
    this.save(s);
  }

  private dispatch(args: string[], cwd: string, scenario: string | undefined): TwinResult | null {
    // Help is answered by clayx from the command list; the twin never runs a command for a help request.
    if (args.includes("--help") || args.includes("-h") || args[0] === "help") return null;
    const path = commandPath(args, commandsOf(activeCliVersion));
    const key = path.join(" ");
    if (Object.hasOwn(resourceCommands, key) && scenario === "no-audiences") return null;
    const parsed = parseClayArgs(key, args, activeCliVersion);
    if (parsed && "error" in parsed) return fail(2, "validation_error", parsed.error);
    // A command a later CLI added is answered only by a twin of a version whose recording has it.
    if (!parsed && (ADDED_IN_1_32.has(key) || RECORDED_ONLY.has(key))) return null;
    const own = scenario !== "no-audiences" ? ownRead(this.workspaceKind(), key, { flag: (name) => flag(args, name), audiences: () => this.load().audiences }) : undefined;
    if (own) return ok(own);
    if (Object.hasOwn(resourceCommands, key)) return this.resource(key, args.slice(path.length), cwd, resourceCommands[key]!);
    if (LIFECYCLE_COMMANDS.has(key)) return this.lifecycle(key, args, path.length, cwd);
    const cat = twinCatalog();
    const pos0 = parsed?.positionals ?? positionals(args, path.length);
    switch (key) {
      case "whoami":
        return ok({ user: { id: "usr_demo", name: "Demo User", email: "demo@example.com" }, onboarded: true });
      case "audiences fields list-values":
        return scenario === "no-audiences" ? null : this.listValues(args, pos0[0]);
      case "audiences records search-count":
      case "audiences records search-ids":
      case "audiences records get":
        return scenario === "no-audiences" ? null : this.records(key, parsed!, cwd);
      case "audiences records search-calls":
        return scenario === "no-audiences" ? null : this.searchCalls(parsed!);
      case "workflows sources list":
        return ok({ data: SOURCES });
      // The twin's workspace has no budget: an empty list is Clay's own answer for a user with none (its help).
      case "budgets list":
        return ok({ data: [] });
      case "claygents list": {
        const search = (flag(args, "search") ?? "").toLowerCase();
        const held = Object.values(this.load().claygents).filter((a) => a.name.toLowerCase().includes(search));
        return ok({ data: held.map(({ id, name, agentType, currentVersionId }) => ({ id, name, agentType, currentVersionId })) });
      }
      case "claygents get": {
        const agents = this.load().claygents;
        const agent = Object.hasOwn(agents, pos0[0] ?? "") ? agents[pos0[0]!]! : undefined;
        // Its help: one with account context is platform-managed, and is not returned.
        if (!agent || agent.agentType === "account") return fail(6, "not_found", `No Claygent ${pos0[0]} in this workspace, or it is platform-managed`);
        // ASSUMED: a new Claygent has no tools, and web search is on.
        return ok({
          id: agent.id, name: agent.name, description: null, version: { id: agent.currentVersionId ?? `${agent.id}_v1`, number: 1 }, prompt: agent.prompt ?? "", model: "simulated", inputSchema: {}, outputSchema: agent.outputSchema ?? null,
          internetSearchEnabled: true, peopleAndCompaniesSearchEnabled: false, tools: agent.tools ?? [],
        });
      }
      // The simulated workspace has none of these: an empty list is Clay's own answer for that (each command's help).
      // ASSUMED: a function's own table isn't in `tables list`.
      case "sequences list":
      case "ad-syncs list":
      case "tables list":
        return key === "tables list" && recordedTables(scenario) ? null : ok({ data: [] });
      case "tables columns get": {
        if (recordedTables(scenario, pos0[0] ?? "")) return null;
        const want = (pos0[0] ?? "").replace(/^function:/, "");
        const columns = cat.functions.find((f) => f.id === `function:${want}`)?.columns;
        return Array.isArray(columns) ? ok({ data: columns }) : fail(6, "not_found", `No table ${pos0[0]} in this workspace`);
      }
      case "workflows code test":
        return this.codeTest(parsed!, cwd);
      case "workflows runs query reference":
        return ok({ reference: RUN_QUERY_REFERENCE });
      case "workflows actions list":
        return ok({ data: listedActions(cat) });
      case "workflows actions search": {
        const q = (flag(args, "query") ?? pos0.join(" ")).toLowerCase();
        const words = q.split(/\s+/).filter(Boolean);
        const limit = Number(flag(args, "limit") ?? 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > 10) return fail(2, "validation_error", "--limit must be a whole number from 1 to 10");
        // ASSUMED: the ranking. Clay ranks by meaning; the twin counts the words an action's names share with the query.
        const score = (a: { name: string; actionKey: string; provider?: string; category?: string }) => words.filter((w) => `${a.provider ?? ""} ${a.name} ${a.actionKey} ${a.category ?? ""}`.toLowerCase().includes(w)).length;
        const hits = listedActions(cat).map((a) => ({ a, score: score(a) })).filter((x) => x.score > 0).sort((x, y) => y.score - x.score);
        return ok({ data: hits.slice(0, limit).map((x) => x.a) });
      }
      case "workflows actions schema": {
        const a = cat.actions.find((x) => x.packageId === pos0[0] && x.actionKey === pos0[1]);
        if (!a && pos0[1] === UNRECORDED_ACTION) return fail(80, "twin_unsupported", `Simulated Clay does not model ${unrecordedAction}`);
        if (!a) return fail(6, "not_found", `No action ${pos0[0]}/${pos0[1]} in this workspace`);
        const { packageId, actionKey, displayName, inputParameters, outputParameters, dynamicParameters = [], requiredInputCombinations } = a;
        const assumption = assumptionOf(a);
        return ok({
          packageId, actionKey, displayName, inputParameters, outputParameters, inputOptionsIncluded: args.includes("--include-options"), dynamicParameters, ...(requiredInputCombinations ? { requiredInputCombinations } : {}),
          // The fields and choices come from a connected account, and none is recorded.
          ...(args.includes("--resolve-dynamic") && dynamicParameters.length ? { resolvedDynamicParameters: dynamicParameters.map((p) => ({ ...p, dynamicData: [], errors: [{ errorMessage: "Simulated Clay has no real account to read these from. Bind a field by its API name, as <container>|<field>", errorStatus: "NOT_SIMULATED", isBlocking: false }] })) } : {}),
          ...(assumption ? { simulatorAssumption: assumption } : {}),
        });
      }
      case "functions list":
        // Published workflow functions come first, newest first (functions list --help). The fixture's own have no creation time.
        return ok({ data: [
          ...Object.values(this.load().workflows).filter((w) => w.type === "subworkflow" && w.publishedSnapshotId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((w) => ({ id: w.id, name: w.name, kind: "workflow_function", description: null, createdAt: w.createdAt, source: "custom" })),
          ...cat.functions.map((f) => ({ id: f.id, name: f.name, kind: f.kind, description: f.description })),
        ] });
      case "functions get": {
        // Like Clay CLI 1.23.0: a table function reads with or without its "function:" prefix; a workflow
        // function reads only as "workflow:wf_…" (its bare id is not_found), and "workflow:" never reads a table function.
        const ref = pos0[0] ?? "";
        const asWorkflow = ref.startsWith("workflow:");
        const want = ref.replace(/^(?:function|workflow):/, "");
        const fn = cat.functions.find((x) => x.id.replace(/^function:/, "") === want && (x.kind === "workflow_function") === asWorkflow);
        if (!fn) return fail(6, "not_found", `Function ${ref} does not exist`);
        // `columns` is what `tables columns get` answers for the function's table.
        const { columns, ...shown } = fn;
        // ASSUMED: Clay's help says `schema` is a string about the table's columns and actions, not how it is laid out. Nothing in Greenware reads it.
        return ok(columns ? { ...shown, schema: JSON.stringify({ columns }) } : shown);
      }
      case "app-accounts list":
        return ok({ data: cat.appAccounts });
      // Clay CLI 1.32. The twin's workspace has no Flex enrollment limit, sequences or tier change: it answers the
      // documented defaults (an eligible workspace without a limit, the default tier, no sequence to export).
      case "sequences get": {
        const seq = this.load().sequences[pos0[0] ?? ""];
        return seq ? ok({ ...seq, url: `https://app.clay.com/sequences/${seq.id}` }) : fail(6, "not_found", `No sequence with id ${pos0[0]}`);
      }
      case "sequences usage":
        return ok({ usage: null });
      case "approvals tier get":
        return ok({ tier: "tier_2" });
      case "sequences events export start":
      case "sequences events export get": {
        const wait = parsed!.flags.get("--wait");
        if (key.endsWith(" get") && parsed!.flags.has("--output") && wait === undefined) return fail(2, "validation_error", "--output needs --wait");
        if (typeof wait === "string") {
          if (!/^[1-9]\d*$/.test(wait)) return fail(2, "validation_error", invalidOption(key, "--wait", wait, "--wait must be a positive integer"));
          if (Number(wait) > 3600) return fail(2, "validation_error", invalidOption(key, "--wait", wait, "--wait must be less than or equal to 3600"));
        }
        return fail(6, "not_found", `No sequence with id ${pos0[0]}`);
      }
      case "audiences records search":
        return scenario === "no-audiences" ? null : this.recordsSearch(parsed!);
      case "audiences export start":
      case "audiences export get":
        return scenario === "no-audiences" ? null : this.audienceExport(key, parsed!);
      case "routines get": {
        const routine = this.load().routines[pos0[0] ?? ""];
        return routine ? ok(routine) : fail(6, "not_found", `No routine with id ${pos0[0]}`);
      }
      case "routines create": {
        const s = this.load();
        const [type, objectId] = pos0;
        const name = flag(args, "name") ?? "";
        if (type !== "workflow") return fail(80, "twin_unsupported", "The twin only registers workflow routines");
        if (name.length < 6 || name.length > 100) return fail(2, "validation_error", "--name must be 6-100 characters");
        const wf = s.workflows[objectId ?? ""];
        if (!wf?.publishedSnapshotId) return fail(6, "not_found", `No published workflow ${objectId}`);
        const id = `workflow:${wf.id}`;
        if (s.routines[id]) return fail(2, "validation_error", `Routine ${id} already exists`);
        s.routines[id] = { id, type: "workflow", name, description: flag(args, "description") ?? null };
        this.save(s);
        return ok(s.routines[id]);
      }
      case "routines update": {
        const s = this.load();
        const routine = s.routines[pos0[0] ?? ""];
        if (!routine) return fail(6, "not_found", "No routine with id " + pos0[0]);
        const name = flag(args, "name");
        const description = flag(args, "description");
        if (name === undefined && description === undefined) return fail(2, "validation_error", "Pass --name or --description");
        if (name !== undefined && (name.length < 6 || name.length > 100)) return fail(2, "validation_error", "--name must be 6-100 characters");
        Object.assign(routine, { name: name ?? routine.name, description: description ?? routine.description });
        this.save(s);
        return ok(routine);
      }
      case "searches preview create": {
        const entity = flag(args, "entity-type");
        if (entity !== "people" && entity !== "companies") return fail(2, "validation_error", "--entity-type must be people or companies");
        return ok({ method: "criteria", provider: "clay", entityType: entity, revision: 1, preview: { totalCount: SEARCH_RECORDS[entity].length, revision: 1 } });
      }
      case "searches query-mode create": {
        const sourceType = /^\s*select\s+from\s+(people|companies)\b/i.exec(flag(args, "query") ?? "")?.[1]?.toLowerCase() as "people" | "companies" | undefined;
        if (!sourceType) return fail(2, "validation_error", "Only people and companies select queries are supported");
        const s = this.load();
        const searchId = this.id(s, "search");
        s.searches[searchId] = { sourceType, returned: 0 };
        this.save(s);
        return ok({ searchId, sourceType });
      }
      case "searches query-mode run": {
        const s = this.load();
        const search = s.searches[pos0[0] ?? ""];
        if (!search) return fail(6, "not_found", `No search ${pos0[0]}`);
        const limit = Number(flag(args, "limit") ?? 20);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail(2, "validation_error", "--limit must be 1-500");
        const all = SEARCH_RECORDS[search.sourceType];
        const data = all.slice(search.returned, search.returned + limit);
        search.returned += data.length;
        s.searchResultsUsed += data.length;
        this.save(s);
        const hasMore = search.returned < all.length;
        return ok({
          data, hasMore, sourceType: search.sourceType, ...(hasMore ? {} : { exhaustionReason: "no_more_results" }),
          periodQuota: { limit: SEARCH_QUOTA, used: s.searchResultsUsed, remaining: Math.max(0, SEARCH_QUOTA - s.searchResultsUsed), resetsAt: "2026-12-01T00:00:00.000Z" },
        });
      }
    }
    if (!key.startsWith("workflows") && !key.startsWith("approvals")) return null;
    const bad = (why: string) => fail(2, "validation_error", why);
    const rawInput = flag(args, "input");
    if (rawInput === undefined && ["workflows triggers create", "workflows triggers update", "workflows nodes create", "workflows nodes insert", "workflows nodes update", "workflows set-outputs", "workflows upsert-outputs"].includes(key)) {
      return bad("required option '--input <json|file|->' not specified");
    }
    let input: unknown;
    try {
      input = readInput(rawInput, cwd);
    } catch (e) {
      return bad(invalidOption(key, "--input", rawInput!, "--input: " + readFailure(rawInput!, e)));
    }
    if (rawInput !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      return bad(invalidOption(key, "--input", rawInput, "--input: must be a JSON object"));
    }
    const s = this.load();
    const pos = parsed?.positionals ?? positionals(args, path.length);
    const getWf = (id: string | undefined): Wf | TwinResult => id && Object.hasOwn(s.workflows, id) ? s.workflows[id]! : fail(6, "not_found", `No workflow with id ${id ?? "(missing)"}`);
    const done = (r: TwinResult) => {
      if (r.exitCode === 0) this.save(s);
      return r;
    };

    const approval = s.functionApprovals[pos[0] ?? ""];
    const confirmingFunction = key === "approvals approve" && approval;
    switch (confirmingFunction ? "workflows groups publish-as-function" : key) {
      case "workflows list":
        return ok({ data: Object.values(s.workflows).map((w) => ({ id: w.id, name: w.name, ...(w.createdUnknown ? {} : { createdAt: w.createdAt }), ...(w.publicationUnknown ? {} : { publishedSnapshotId: w.publishedSnapshotId }) })) });
      case "workflows create": {
        const name = flag(args, "name");
        if (name === undefined) return bad("required option '--name <name>' not specified");
        if (!name.trim()) return bad(invalidOption(key, "--name", name, "--name must not be empty"));
        if (name.length > 255) return bad(invalidOption(key, "--name", name, "--name must be at most 255 characters"));
        if (flag(args, "budget-id") === "") return bad(invalidOption(key, "--budget-id", "", "--budget-id must not be empty"));
        const rawPreset = parsed?.flags.get("--preset");
        if (typeof rawPreset === "string") {
          // Clay CLI 1.32: a preset configures a draft from a saved people search. The twin checks it as the CLI does,
          // then says it doesn't model presets rather than invent the draft they build.
          let preset: unknown;
          try {
            preset = readInput(rawPreset, cwd);
          } catch (e) {
            return bad(invalidOption(key, "--preset", rawPreset, "--preset: " + readFailure(rawPreset, e)));
          }
          if (!isObject(preset)) return bad(invalidOption(key, "--preset", rawPreset, "--preset: must be a JSON object"));
          // 1.39.0's recording adds onboarding-outbound (ORCHID-685); `--preset` stays gated whatever its kind.
          const kinds = atLeast(1, 39) ? ["people-onboarding", "onboarding-outbound", "hosted-form"] : ["people-onboarding", "hosted-form"];
          if (typeof preset.kind !== "string" || !kinds.includes(preset.kind)) {
            return bad(invalidOption(key, "--preset", rawPreset, `--preset: Invalid discriminator value. Expected ${kinds.map((k) => `'${k}'`).join(" | ")}`));
          }
          return fail(80, "twin_unsupported", `Simulated Clay does not model the ${preset.kind} workflow preset`);
        }
        const id = this.id(s, "wf");
        s.workflows[id] = Workflow.parse({ id, name, createdAt: new Date().toISOString(), budgetId: flag(args, "budget-id") ?? null });
        const w = s.workflows[id]!;
        return done(ok({ id, name, description: null, publishedSnapshotId: null, url: `https://app.clay.com/workflows/${id}`, createdAt: w.createdAt, creator: { id: "usr_demo" } }));
      }
      case "workflows get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ id: w.id, name: w.name, ...(w.createdUnknown ? {} : { createdAt: w.createdAt }), type: w.type, ...(w.publicationUnknown === "everywhere" ? {} : { publishedSnapshotId: w.publishedSnapshotId }), budgetId: w.budgetId, onNodeFailure: w.onNodeFailure, url: `https://app.clay.com/workflows/${w.id}` });
      }
      case "workflows update": {
        const budget = flag(args, "budget-id");
        const others = ["name", "description", "type", "on-node-failure", "clear-on-node-failure"].filter((n) => parsed!.flags.has("--" + n));
        if (budget === "") return bad(invalidOption(key, "--budget-id", "", "--budget-id must not be empty"));
        if (budget !== undefined && others.length) return bad("--budget-id cannot be used with --name, --description, --type, --on-node-failure, or --clear-on-node-failure");
        if (budget === undefined && !others.length) return bad("either --budget-id, or at least one of --name, --description, --type, --on-node-failure, or --clear-on-node-failure, is required");
        if (others.includes("on-node-failure") && others.includes("clear-on-node-failure")) return bad("pass at most one of --on-node-failure or --clear-on-node-failure");
        if (flag(args, "name") === "") return bad(invalidOption(key, "--name", "", "--name must not be empty"));
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const name = flag(args, "name");
        if (name) w.name = name;
        if (budget !== undefined) w.budgetId = budget;
        if (parsed!.flags.has("--on-node-failure")) w.onNodeFailure = flag(args, "on-node-failure") ?? null;
        if (parsed!.flags.has("--clear-on-node-failure")) w.onNodeFailure = null;
        return done(ok({ id: w.id, name: w.name }));
      }
      // Clay CLI 1.32: a function draft's outputs. Clay checks the input's shape before any request
      // (outputsInputProblem); the bindings are checked here as the help describes them: every output field has one
      // binding to a node of this workflow, by a JSONPath. Only the draft changes: nothing is published.
      case "workflows get-outputs":
      case "workflows set-outputs":
      case "workflows upsert-outputs": {
        if (!pos[0]) return bad("Too small: expected string to have >=1 characters");
        const problem = key === "workflows get-outputs" ? null : outputsInputProblem(input);
        if (problem) return bad(problem);
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const view = () => ok({ workflowId: w.id, outputSchema: w.outputSchema, outputRefs: w.outputRefs });
        if (key === "workflows get-outputs") return view();
        const given = input as { outputSchema: { properties: Record<string, unknown>; required?: unknown } & Record<string, unknown>; outputRefs: Record<string, { sourceNodeId: string; path: string }> };
        const names = Object.keys(given.outputSchema.properties);
        const unbound = names.find((n) => !Object.hasOwn(given.outputRefs, n));
        if (unbound !== undefined) return bad(`outputRefs has no binding for output "${unbound}"`);
        const stray = Object.keys(given.outputRefs).find((n) => !names.includes(n));
        if (stray !== undefined) return bad(`outputRefs.${stray} binds an output outputSchema.properties does not declare`);
        for (const [n, ref] of Object.entries(given.outputRefs)) {
          if (!w.nodes.some((x) => x.id === ref.sourceNodeId)) return bad(`outputRefs.${n}: no node ${ref.sourceNodeId} in workflow ${w.id}`);
          if (!ref.path.startsWith("$")) return bad(`outputRefs.${n}: path must be a JSONPath starting with $`);
        }
        const required = given.outputSchema.required;
        if (required !== undefined && (!Array.isArray(required) || required.some((r) => typeof r !== "string" || !names.includes(r)))) {
          return bad("outputSchema.required may name only fields in outputSchema.properties");
        }
        if (key === "workflows set-outputs") {
          w.outputSchema = { ...given.outputSchema, type: "object" } as Wf["outputSchema"];
          w.outputRefs = { ...given.outputRefs };
        } else {
          // Only the named fields change; `required`, when given, sets which of them are required.
          const kept = (w.outputSchema.required ?? []).filter((r) => required === undefined || !names.includes(r));
          const now = required === undefined ? kept : [...kept, ...(required as string[])];
          const { required: _old, ...rest } = w.outputSchema;
          w.outputSchema = { ...rest, properties: { ...w.outputSchema.properties, ...given.outputSchema.properties }, ...(now.length ? { required: now } : {}) };
          w.outputRefs = { ...w.outputRefs, ...given.outputRefs };
        }
        return done(view());
      }
      // Clay CLI 1.32. The twin's workspace is on a plan with no per-workflow run limit, which Clay answers as null.
      case "workflows usage": {
        if (!pos[0]) return bad("command-argument value '' is invalid for argument 'workflowId'. workflowId must not be empty");
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ runs: null });
      }
      case "workflows triggers create": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const { triggerType, ...settings } = (input ?? {}) as { triggerType?: string } & Record<string, unknown>;
        if (!triggerType) return fail(2, "validation_error", "--input must include triggerType");
        for (const readOnly of ["id", "webhookUrl", "outputSchema"]) if (readOnly in settings) return bad(`--input: ${readOnly} is read-only and cannot be set`);
        const t = Trigger.parse({ id: this.id(s, "trg"), nodeId: this.id(s, "tn"), triggerType, settings });
        w.triggers.push(t);
        this.snapshot(s, w);
        return done(ok({ resourceType: "trigger", resourceId: t.id, workflowNodeId: t.nodeId, operation: "created" }));
      }
      case "workflows triggers list": {
        const id = flag(args, "workflow-id");
        if (flag(args, "scope") === "live") {
          if (args.length !== path.length + (id ? 4 : 2)) return null;
          const one = id ? getWf(id) : null;
          if (one && "exitCode" in one) return one;
          const each = (one ? [one] : Object.values(s.workflows)).map((w) => ({ w, live: liveTriggers(w) }));
          if (each.some((x) => !x.live)) return null;
          return ok({ scope: "live", data: each.flatMap(({ w, live }) => live!.map((t) => ({
            id: t.id, triggerType: t.triggerType, status: t.status, settings: { triggerType: t.triggerType, ...listedSettings(t.settings) }, reactionSettings: { workflowId: w.id, ...(t.pinnedSnapshotId ? { snapshotId: t.pinnedSnapshotId } : {}) },
            hasUnpublishedChanges: t.edited, liveVersionId: w.publishedSnapshotId, isSystemGenerated: false,
          }))) });
        }
        const workflows = Object.values(s.workflows).filter((w) => !id || w.id === id);
        return ok({ data: workflows.flatMap((w) => w.triggers.map((t) => ({
          id: t.id,
          nodeId: t.nodeId,
          triggerType: t.triggerType,
          status: t.status,
          settings: listedSettings(t.settings),
          reactionSettings: { workflowId: w.id },
          scope: "workflow",
          hasUnpublishedChanges: false,
          liveVersionId: t.status === "draft" ? null : w.publishedSnapshotId,
          isSystemGenerated: false,
        }))) });
      }
      case "workflows triggers get": {
        const trigger = Object.values(s.workflows).flatMap((w) => w.triggers).find((t) => t.id === pos[0]);
        if (!trigger) return fail(6, "not_found", `No trigger ${pos[0]}`);
        return ok({ id: trigger.id, workflowNodeId: trigger.nodeId, triggerType: trigger.triggerType, ...trigger.settings });
      }
      case "workflows triggers update": {
        // A trigger deleted in the draft is still there to pause while its published version is live.
        const held = Object.values(s.workflows).flatMap((w) => [...w.triggers, ...publishedTriggers(w)].map((trigger) => ({ w, trigger }))).find((x) => x.trigger.id === pos[0]);
        if (!held) return fail(6, "not_found", `No trigger ${pos[0]}`);
        const { w, trigger } = held;
        const { status, ...changes } = (input ?? {}) as { status?: string } & Record<string, unknown>;
        const resume = args.includes("--resume-paused-runs");
        for (const readOnly of ["id", "webhookUrl", "outputSchema"]) if (readOnly in changes) return bad(`--input: ${readOnly} is read-only and cannot be updated`);
        if (status !== undefined && Object.keys(changes).length) return bad("A status change must be sent on its own, not alongside other fields");
        if (resume && status !== "live") return bad('--resume-paused-runs needs --input {"status":"live"}');
        if (changes.batchProcessing !== undefined && trigger.triggerType !== "audience_scheduled") return bad("batchProcessing applies to audience_scheduled triggers only");
        if (status === "paused" && trigger.status !== "live") return bad("Only a live trigger can be paused");
        if (status === "live" && trigger.status !== "paused" && !(trigger.status === "live" && resume)) return bad("Only a paused trigger can be resumed; a trigger goes live for the first time by publishing the workflow");
        if (status !== undefined && status !== "live" && status !== "paused") return bad(`--input: status must be "live" or "paused"`);
        if (status !== undefined) trigger.status = status;
        if (status === "paused") this.pauseWithTrigger(s, w, trigger.id);
        Object.assign(trigger.settings, changes);
        // Live Clay snapshots a trigger edit only when it changes the graph (the input schema). Settings take
        // effect at publish and leave the snapshot alone, so a snapshot comparison never sees them.
        if (Object.keys(changes).some((k) => !SETTINGS_ONLY.includes(k))) this.snapshot(s, w);
        return done(ok({ resourceType: "trigger", resourceId: trigger.id, workflowNodeId: trigger.nodeId, operation: "updated", appliedUpdates: Object.keys(input as object).map((field) => ({ field, success: true })) }));
      }
      case "workflows triggers csv upload": {
        const w = Object.values(s.workflows).find((x) => x.triggers.some((t) => t.id === pos[0]));
        const trigger = w?.triggers.find((t) => t.id === pos[0]);
        if (!w || !trigger) return fail(6, "not_found", `No trigger ${pos[0]}`);
        const file = flag(args, "file");
        if (file === undefined) return bad("required option '--file <path.csv>' not specified");
        if (trigger.triggerType !== "csv_upload") return bad(`${trigger.id} is not a csv_upload trigger`);
        let text: string;
        try {
          text = readFileSync(resolve(cwd, file), "utf8");
        } catch (e) {
          return bad(`--file: ${readFailure(file, e)}`);
        }
        const [headers = [], ...lines] = parseCsv(text.replace(/^\uFEFF/, ""));
        if (!headers.some((h) => h.trim())) return bad("--file: the file has no header row");
        trigger.csvRows = lines.map((cells) => Object.fromEntries(headers.map((h, i) => [h.trim(), cells[i] ?? ""])));
        trigger.settings.inputSchema = { type: "object", properties: Object.fromEntries(headers.map((h) => [h.trim(), { type: "string" }])) };
        this.snapshot(s, w);
        return done(ok({ trigger: { id: trigger.id }, csvFile: { filename: file.split("/").at(-1), fileSize: Buffer.byteLength(text), headers } }));
      }
      case "workflows nodes create":
      case "workflows nodes insert": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const spec = (input ?? {}) as Record<string, unknown>;
        if (typeof spec.nodeType !== "string" || typeof spec.name !== "string") {
          return fail(2, "validation_error", "node spec needs nodeType and name (not type/title)");
        }
        if (spec.nodeType === "classify") return fail(2, "validation_error", 'There is no "classify" nodeType. A Classify step is a Use AI tool node.');
        for (const e of (spec.incomingEdges as unknown[] | undefined) ?? []) {
          const r = Edge.safeParse(e);
          if (!r.success) return fail(2, "validation_error", "incomingEdges entries use { sourceNode } (sourceNodeId exists only on the read side)");
        }
        const refused = schemaProblem(spec);
        if (refused) return bad(refused);
        const { outgoingEdges: _out, ...fields } = spec;
        const node = { ...fields, id: this.id(s, "nd") } as NodeT;
        syncClaygent(node, fields, s.claygents);
        this.recreateEdges(s, node);
        w.nodes.push(node);
        this.snapshot(s, w);
        return done(ok({ nodeId: node.id, operation: "created", appliedUpdates: Object.keys(spec).map((field) => ({ field, success: true })) }));
      }
      case "workflows nodes get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        return ok({ node: nodeView(w, n) });
      }
      case "workflows nodes update": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        // outgoingEdges is read-only: Clay derives it from the other nodes' incoming edges.
        const { outgoingEdges: _out, ...spec } = (input ?? {}) as Record<string, unknown>;
        const refused = schemaProblem(spec) ?? (isAccountAgent(n) ? accountAgentProblem(spec) : null);
        if (refused) return bad(refused);
        // Like the real CLI: top-level fields replace; incomingEdges is a FULL replacement, not a merge.
        Object.assign(n, spec, { id: n.id });
        syncClaygent(n, spec, s.claygents);
        this.recreateEdges(s, n);
        this.snapshot(s, w);
        return done(ok({ nodeId: n.id, operation: Object.keys(spec).length ? "updated" : "noop", appliedUpdates: Object.keys(spec).map((field) => ({ field, success: true })) }));
      }
      case "workflows nodes create-account-agent":
      case "workflows nodes upgrade-to-account-agent": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        const name = parsed!.flags.get("--name");
        if (typeof name === "string" && !name.trim()) return bad(invalidOption(key, "--name", name, "--name must not be empty"));
        const agent = key.endsWith(" create-account-agent") ? createAccountAgent(w, n, s.claygents, typeof name === "string" ? name : "Claygent") : upgradeToAccountAgent(w, n, s.claygents);
        if (typeof agent === "string") return bad(agent);
        this.snapshot(s, w);
        return done(ok({ nodeId: n.id, accountAgent: { id: agent.id } }));
      }
      case "workflows nodes delete": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const before = w.nodes.length;
        w.nodes = w.nodes.filter((x) => x.id !== pos[1]);
        if (w.nodes.length === before) return fail(6, "not_found", `No node ${pos[1]}`);
        this.snapshot(s, w);
        return done(ok({ nodeId: pos[1], operation: "deleted" }));
      }
      case "workflows graph get": {
        const mode = flag(args, "mode");
        if (mode !== undefined && mode !== "summary" && mode !== "full") return bad(invalidOption(key, "--mode", mode, "Allowed choices are summary, full."));
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const full = flag(args, "mode") === "full";
        return ok({
          mode: full ? "full" : "summary",
          summary: {
            workflowId: w.id,
            workflowName: w.name,
            workflowUrl: `https://app.clay.com/workflows/${w.id}`,
            triggers: w.triggers.map((t) => ({ id: t.id, nodeId: t.nodeId, triggerType: t.triggerType })),
            nodeCount: w.nodes.length,
            nodeGroups: w.groups.map((g) => ({ id: g.id, name: g.name, nodes: g.nodeIds.map((id) => ({ id })) })),
            nodes: w.nodes.map((n) => ({ id: n.id, name: n.name, nodeType: n.nodeType, contentPreview: null })),
            edges: allEdges(w).map(({ isDefaultRoute: _d, ...e }) => e),
          },
          nodes: full ? w.nodes.map((n) => nodeView(w, n)) : undefined,
        });
      }
      case "workflows graph validate": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const { errors, warnings } = validateGraph(w, (id) => !!this.savedAudience(s, id));
        return ok({ valid: errors.length === 0, errors, warnings, suggestions: [] }); // exit 0 either way, like the real CLI
      }
      case "workflows graph format": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const { errors, warnings } = validateGraph(w, (id) => !!this.savedAudience(s, id));
        const report = (suggestions: string[]) => ok({ valid: errors.length === 0, errors, warnings, suggestions });
        if (!w.nodes.length) return report([]);
        // Clay takes a snapshot before the layout and one after (mechanics reference, §5). The twin keeps no positions.
        this.snapshot(s, w);
        this.snapshot(s, w);
        return done(report([`Workflow re-layouted: ${w.nodes.length} nodes repositioned`]));
      }
      case "workflows groups add-nodes": {
        const raw = parsed!.flags.get("--node-ids");
        if (raw === undefined) return bad("required option '--node-ids <id,id,...>' not specified");
        const added = [...new Set(String(raw).split(",").map((x) => x.trim()).filter(Boolean))];
        if (!added.length) return bad(invalidOption(key, "--node-ids", String(raw), "--node-ids requires at least one id"));
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const group = w.groups.find((g) => g.id === pos[1]);
        if (!group) return fail(6, "not_found", `No group ${pos[1]}`);
        for (const id of added) {
          if (w.triggers.some((t) => t.nodeId === id)) return bad(`${id} is a trigger: a group holds no trigger nodes`);
          if (!w.nodes.some((n) => n.id === id)) return bad(`No node ${id} in workflow ${w.id}`);
          const holder = w.groups.find((g) => g.nodeIds.includes(id));
          if (holder) return bad(`Node ${id} is already in group ${holder.id}`);
        }
        const nodeIds = [...group.nodeIds, ...added];
        const between = leavesAndReenters(w.nodes as Node[], (n) => edgesOf(n as NodeT), new Set(nodeIds));
        if (between) return bad(`Node ${between} is outside the group but both downstream and upstream of it, so the group would not be valid`);
        group.nodeIds = nodeIds;
        this.snapshot(s, w);
        return done(ok({ operation: "nodes_added", nodeGroup: { id: group.id, name: group.name }, nodes: nodeIds.map((id) => ({ id })) }));
      }
      case "workflows groups create": {
        const rawIds = flag(args, "node-ids");
        if (rawIds !== undefined && rawIds.split(",").filter(Boolean).length < 2) return bad(invalidOption(key, "--node-ids", rawIds, "--node-ids requires at least 2 ids"));
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const nodeIds = [...new Set(rawIds?.split(",") ?? [])];
        if (nodeIds.length < 2 || !nodeIds.every((id) => w.nodes.some((n) => n.id === id) && !w.groups.some((g) => g.nodeIds.includes(id)))) {
          return fail(2, "validation_error", "Choose at least two ungrouped, non-trigger nodes");
        }
        const group = { id: this.id(s, "wfg"), name: flag(args, "name") ?? "Function", nodeIds };
        w.groups.push(group);
        this.snapshot(s, w);
        return done(ok({ operation: "created", nodeGroup: { id: group.id, name: group.name }, nodes: nodeIds.map((id) => ({ id })) }));
      }
      case "workflows groups publish-as-function": {
        const w = getWf(confirmingFunction ? confirmingFunction.workflowId : pos[0]);
        if ("exitCode" in w) return w;
        const group = w.groups.find((g) => g.id === (confirmingFunction ? confirmingFunction.nodeGroupId : pos[1]));
        if (!group) return fail(6, "not_found", `No group ${pos[1]}`);
        if (!confirmingFunction && process.env.GW_TWIN_PUBLISH_APPROVAL === "1") {
          const id = this.id(s, "aar");
          s.functionApprovals[id] = { id, workflowId: w.id, nodeGroupId: group.id };
          this.save(s);
          return { exitCode: 1, stdout: "", stderr: JSON.stringify({ error: { code: "approval_required", message: "Publishing the function needs approval", details: { actionApprovalRequestId: id } } }) };
        }
        if (validateGraph(w, (id) => !!this.savedAudience(s, id)).errors.length) return fail(2, "validation_error", "Cannot publish an invalid function draft");
        const members = w.nodes.filter((n) => group.nodeIds.includes(n.id));
        const inputs = members.flatMap((n) => edgesOf(n).filter((e) => !group.nodeIds.includes(e.sourceNode)));
        if (members.length !== group.nodeIds.length || inputs.length !== 1 ||
            members.some((n) => edgesOf(n).length !== 1 || (n.nodeType !== "conditional" && allEdges(w).filter((e) => e.sourceNodeId === n.id).length > 1))) {
          return fail(80, "twin_unsupported", "The twin only converts grouped nodes with one way in that branch at a rule step and don't join again");
        }
        const fn = Workflow.parse({ id: this.id(s, "wf"), type: "subworkflow", name: flag(args, "name") ?? group.name, createdAt: new Date().toISOString() });
        const trigger = Trigger.parse({ id: this.id(s, "trg"), nodeId: this.id(s, "tn"), triggerType: "manual" });
        fn.triggers.push(trigger);
        fn.nodes = members.map((n) => ({ ...n, incomingEdges: edgesOf(n).map((e) => group.nodeIds.includes(e.sourceNode) ? e : { sourceNode: trigger.nodeId }) }));
        this.snapshot(s, fn);
        fn.publishedSnapshotId = fn.snapshots[0]!.id;
        fn.versions = 1;
        keepPublished(fn);
        s.workflows[fn.id] = fn;
        keepLatest(w);
        const call = { id: this.id(s, "nd"), name: group.name, nodeType: "subworkflow_call", subworkflowId: fn.id, incomingEdges: inputs };
        w.nodes = w.nodes.filter((n) => !group.nodeIds.includes(n.id)).map((n) => ({
          ...n, incomingEdges: edgesOf(n).map((e) => group.nodeIds.includes(e.sourceNode) ? { ...e, sourceNode: call.id } : e),
        }));
        w.nodes.push(call);
        w.groups = w.groups.filter((g) => g.id !== group.id);
        this.snapshot(s, w);
        keepLatest(w);
        if (confirmingFunction) Object.assign(confirmingFunction, { functionId: fn.id, decidedAt: fn.createdAt });
        return done(ok({ operation: "published", workflow: { id: fn.id, name: fn.name } }));
      }
      case "workflows diagram": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ format: "mermaid", diagram: mermaid(w) });
      }
      case "workflows estimate-credits": {
        if (flag(args, "node") !== undefined && flag(args, "trigger-node") !== undefined) return bad("--node and --trigger-node cannot be combined");
        if (args.includes("--published") && flag(args, "snapshot-id") !== undefined) return bad("--published and --snapshot-id cannot be combined");
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const nodeId = flag(args, "node");
        const nodes = nodeId ? w.nodes.filter((n) => n.id === nodeId) : w.nodes;
        return ok({ workflow: { id: w.id }, version: args.includes("--published") ? "published" : "draft", estimatedCredits: nodes.length ? estimate({ ...w, nodes }) : null });
      }
      case "workflows snapshots get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const snap = w.snapshots.find((x) => x.id === pos[1]);
        if (!snap) return fail(6, "not_found", `No snapshot ${pos[1]} of workflow ${pos[0]}`);
        // The twin keeps the graph of the versions that were published, and of the draft as it stands.
        const nodes = w.publishedGraphs[snap.id]?.nodes ?? (w.snapshots[0]?.id === snap.id ? w.nodes : ((snap.graph?.nodes as typeof w.nodes | undefined) ?? null));
        if (!nodes) return fail(80, "twin_unsupported", `Simulated Clay kept no graph for snapshot ${snap.id}: only published versions and the current draft`);
        return ok({ id: snap.id, workflow: { id: w.id }, hash: snap.hash, createdAt: snap.createdAt, containsCycles: false, nodes, edges: allEdges({ ...w, nodes }) });
      }
      case "workflows versions list": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ data: w.versionLog.map((v) => ({ id: v.id, number: v.number, name: null, label: `V${v.number}`, notes: null, publishedAt: v.publishedAt })) });
      }
      case "workflows snapshots list": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ data: w.snapshots.map(({ graph: _g, ...snapshot }) => snapshot) });
      }
      case "workflows snapshots get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const held = w.snapshots.find((x) => x.id === pos[1]);
        if (!held) return fail(6, "not_found", `No snapshot ${pos[1]} on workflow ${w.id}`);
        if (!held.graph) return fail(80, "twin_unsupported", "Simulated Clay keeps the graph of the latest and the published snapshot only");
        const only = flag(args, "node-id");
        return ok({ id: held.id, workflow: { id: w.id }, hash: held.hash, createdAt: held.createdAt, containsCycles: false, nodes: held.graph.nodes.filter((n) => only === undefined || n.id === only), edges: held.graph.edges });
      }
      case "workflows snapshots restore": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return fail(2, "validation_error", "The twin does not keep full graph history; rebuild the node instead.");
      }
      case "workflows test-data seed":
      case "workflows test-data list":
      case "workflows test-data add":
      case "workflows test-data delete":
      case "workflows test-data run": {
        const rawRows = flag(args, "rows");
        const rawCount = flag(args, "count");
        const rowsInvalid = (why: string) => bad(invalidOption(key, "--rows", rawRows ?? "", why));
        let given: { inputs?: Record<string, unknown>; label?: string; origin?: string; recordId?: number }[] = [];
        if (key === "workflows test-data add") {
          if (rawRows !== undefined) {
            let value: unknown;
            try {
              value = readInput(rawRows, cwd);
            } catch (e) {
              return rowsInvalid("--rows: " + readFailure(rawRows, e));
            }
            if (!Array.isArray(value)) return rowsInvalid("--rows: must be a JSON array of rows");
            if (!value.length) return rowsInvalid("--rows: must hold at least one row");
            if (value.length > 50) return rowsInvalid("--rows: must hold at most 50 rows");
            for (const [i, row] of value.entries()) {
              const r = row as { inputs?: unknown; recordId?: unknown } | null;
              if (r && typeof r === "object" && r.recordId !== undefined) {
                if (!Number.isInteger(r.recordId)) return rowsInvalid(`--rows: row ${i}: "recordId" must be an integer`);
              } else if (!r || typeof r.inputs !== "object" || r.inputs === null || Array.isArray(r.inputs)) return rowsInvalid(`--rows: row ${i}: "inputs" must be a JSON object keyed by input name`);
            }
            given = value;
          }
          if (rawCount !== undefined) {
            if (!/^\d+$/.test(rawCount) || Number(rawCount) < 1) return bad(invalidOption(key, "--count", rawCount, "--count must be a positive integer"));
            if (Number(rawCount) > 50) return bad(invalidOption(key, "--count", rawCount, "--count must be less than or equal to 50"));
          }
          if ((rawRows === undefined) === (rawCount === undefined)) return bad("Pass exactly one of --rows or --count");
        }
        const ids = rawRows?.split(",").filter(Boolean) ?? [];
        if (key === "workflows test-data delete" || key === "workflows test-data run") {
          if (key === "workflows test-data delete" && rawRows === undefined) return bad("required option '--rows <ids>' not specified");
          if (rawRows !== undefined && !ids.length) return rowsInvalid("--rows requires at least one id");
          if (ids.length > 50) return rowsInvalid("--rows accepts at most 50 ids");
        }
        const all = args.includes("--all");
        if (key === "workflows test-data run" && (rawRows === undefined) === !all) return bad("Pass exactly one of --rows or --all");
        // Clay CLI 1.32: --wait <seconds> (at most 30) returns each run's latest result; the detail flags need it.
        const rawWait = key === "workflows test-data run" ? parsed?.flags.get("--wait") : undefined;
        if (rawWait !== undefined) {
          if (typeof rawWait !== "string" || !/^[1-9]\d*$/.test(rawWait)) return bad(invalidOption(key, "--wait", String(rawWait), "--wait must be a positive integer"));
          if (Number(rawWait) > 30) return bad(invalidOption(key, "--wait", rawWait, "--wait must be less than or equal to 30"));
        } else if (key === "workflows test-data run" && ["--nodes", "--verbose", "--node-id"].some((f) => parsed?.flags.has(f))) {
          return bad("--nodes, --verbose, and --node-id require --wait");
        }

        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const trigger = this.datasetTrigger(w, flag(args, "trigger"));
        if ("exitCode" in trigger) return trigger;
        const liveRow = (r: z.infer<typeof Row>) => ({ id: r.id, origin: r.origin, label: r.label, inputs: r.inputs, ...(r.record ? { record: r.record } : {}), ...(r.lastRun ? { lastRun: r.lastRun } : {}), createdAt: r.createdAt });
        const draw = (rows: DatasetRow[]) => rows.map((row) => ({ ...row, id: this.id(s, "wfts"), createdAt: new Date().toISOString() }));
        if (key === "workflows test-data list") return ok({ trigger: { id: trigger.id }, data: trigger.testRows.map(liveRow) });
        if (key === "workflows test-data seed") {
          if (trigger.testRows.length || trigger.seeded) return ok({ trigger: { id: trigger.id }, seeded: false, data: trigger.testRows.map(liveRow) });
          const { rows } = this.sourceRows(s, trigger, 0, 10);
          trigger.testRows = draw(rows);
          trigger.seeded = true;
          trigger.drawn = rows.length;
          return done(ok({ trigger: { id: trigger.id }, seeded: rows.length > 0, data: trigger.testRows.map(liveRow) }));
        }
        if (key === "workflows test-data add") {
          const added: z.infer<typeof Row>[] = [];
          let hasMore = false;
          if (rawCount !== undefined) {
            if (trigger.triggerType === "action_source_scheduled") return bad("--count is not available on a Find leads trigger; use test-data seed for its first hits");
            const more = this.sourceRows(s, trigger, trigger.drawn, Number(rawCount));
            trigger.drawn += more.rows.length;
            added.push(...draw(more.rows));
            hasMore = more.hasMore;
          } else {
            if (given.some((r) => r.recordId !== undefined) && !holdsRecordSamples(trigger.triggerType)) return bad(RECORD_SAMPLE_REFUSAL);
            const entity: EntityType = trigger.settings.entityType === "CONTACT" ? "people" : "companies";
            const known = new Set(trigger.testRows.flatMap((r) => (r.record ? [r.record.id] : [])));
            for (const row of given) {
              if (row.recordId === undefined) {
                const inputs = row.inputs!;
                // ASSUMED: Clay keeps the origin its caller gives, whichever it is: its help lists the field and says rows "default to" manual.
                added.push(...draw([{ origin: row.origin ?? "manual", label: row.label ?? String(Object.values(inputs).find((v) => typeof v === "string" || typeof v === "number") ?? ""), inputs }]));
                continue;
              }
              const record = RECORDS[entity].find((r) => r.id === row.recordId);
              if (!record) return bad(`Record ${row.recordId} is not in this workspace's ${entity}`);
              if (known.has(record.id)) continue;
              known.add(record.id);
              added.push(...draw([{ origin: "record", label: row.label ?? String(record.fields.org_name ?? record.fields.first_name ?? record.id), inputs: { ...record.fields }, record: { id: record.id } }]));
            }
          }
          if (trigger.testRows.length + added.length > 50) return bad("A test dataset holds at most 50 rows");
          trigger.testRows.push(...added);
          return done(ok({ trigger: { id: trigger.id }, data: added.map(liveRow), hasMore }));
        }
        if (key === "workflows test-data delete") {
          const prior = trigger.testRows.length;
          trigger.testRows = trigger.testRows.filter((r) => !ids.includes(r.id));
          return done(ok({ deletedCount: prior - trigger.testRows.length }));
        }
        const wanted = all ? trigger.testRows.map((r) => r.id) : ids;
        if (!wanted.length) return bad("--all on an empty test dataset: seed or add rows first");
        const { errors, warnings } = validateGraph(w, (id) => !!this.savedAudience(s, id));
        const est = estimate(w);
        const snap = w.snapshots[0]?.id ?? "snap_none";
        const data: { row: { id: string }; run: { id: string } }[] = [];
        const failedRows: { id: string }[] = [];
        const unstarted = Array.isArray(this.rowFailures) ? wanted.filter((id) => (this.rowFailures as string[]).includes(id)) : wanted.slice(0, this.rowFailures ?? 0);
        for (const id of wanted) {
          const row = trigger.testRows.find((r) => r.id === id);
          if (!row || unstarted.includes(id)) {
            failedRows.push({ id });
            continue;
          }
          const cost = nextRunCost(this.root) ?? est;
          const broken = errors.length > 0 || warnings.some((x) => x.code === "default_target_node_id");
          const run = {
            id: this.id(s, "wfr"),
            workflowId: w.id,
            rowId: row.id,
            snapshotId: snap,
            startedAt: new Date().toISOString(),
            status: broken ? "failed" : "completed",
            error: errors[0]?.message ?? (broken ? "no default route connected" : undefined),
            dataCreditsUsed: broken ? 0 : cost.data,
            actionCreditsUsed: broken ? 0 : cost.action,
            ...this.timing(s),
          };
          s.runs[run.id] = run;
          row.lastRun = { id: run.id };
          data.push({ row: { id: row.id }, run: { id: run.id } });
        }
        this.followGraph(s, w, trigger, data.map(({ run }) => s.runs[run.id]!), est);
        // --wait: the wait is shared by every row. A twin run finishes at its readyAt tick (each tick a second here);
        // a run still unfinished when the wait runs out is timed_out, with the result last read.
        const waited: Record<string, { waitStatus: string; result: unknown }> = {};
        if (typeof rawWait === "string") {
          const until = s.clock + Number(rawWait);
          const last = Math.max(s.clock, ...data.map(({ run }) => s.runs[run.id]!.readyAt ?? s.clock));
          s.clock = Math.min(until, last);
          for (const { run } of data) {
            const r = s.runs[run.id]!;
            waited[run.id] = { waitStatus: this.runView(s, r).settled ? "stopped" : "timed_out", result: this.runResult(s, r, parsed!) };
          }
        }
        const withWait = <T extends object>(entry: T, runId: string) => (waited[runId] ? { ...entry, ...waited[runId] } : entry);
        // Clay answers a test run on an audience trigger with workflow run ids; other triggers (a function
        // play's csv, a manual or webhook draft) with the inline rows it ran. Key on the trigger, not on
        // whether --trigger was passed: function plays pass it too.
        return done(ok(trigger.triggerType.startsWith("audience_")
          ? { trigger: { id: trigger.id }, runs: data.map(({ row, run }) => withWait({ rowId: row.id, workflowRunId: run.id }, run.id)), failedRowIds: failedRows.map(({ id }) => id) }
          : { trigger: { id: trigger.id }, data: data.map((d) => withWait(d, d.run.id)), failedRows }));
      }
      case "workflows runs get": {
        const runId = pos.at(-1) ?? "";
        if (!runId) return bad("command-argument value '' is invalid for argument 'runId'. runId must not be empty");
        const wait = flag(args, "wait");
        if (wait !== undefined && !/^[1-9]\d*$/.test(wait)) return bad("--wait <seconds> is not a positive integer");
        const run = s.runs[runId];
        if (!run) return fail(6, "not_found", `No run ${runId}`);
        if (args.includes("--wait")) this.tick(s, wait === undefined ? run.readyAt : Math.min(run.readyAt ?? s.clock, s.clock + Number(wait)));
        const result = this.runResult(s, run, parsed!);
        if (!args.includes("--wait")) this.tick(s);
        return ok(result);
      }
      case "workflows runs pause": {
        const run = s.runs[pos[1] ?? ""];
        if (!run || run.workflowId !== pos[0]) return fail(6, "not_found", `No run ${pos[1]} on workflow ${pos[0]}`);
        const view = this.runView(s, run);
        if (view.settled) return bad(`Run ${run.id} is already ${view.status}`);
        s.runs[run.id] = { ...run, status: "paused", readyAt: undefined, dataCreditsUsed: view.data, actionCreditsUsed: view.action };
        return done(ok({ runId: run.id, status: "paused" }));
      }
      case "workflows runs list": {
        const limit = flag(args, "limit");
        if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1)) return bad(invalidOption(key, "--limit", limit, "--limit must be a positive integer"));
        if (limit !== undefined && Number(limit) > 100) return bad(invalidOption(key, "--limit", limit, "--limit must be less than or equal to 100"));
        const statuses = args.flatMap((a, i) => (a === "--status" ? [args[i + 1]!] : []));
        const unknown = statuses.find((x) => !RUN_STATUSES.includes(x));
        if (unknown !== undefined) return bad(invalidOption(key, "--status", unknown, `--status must be one of: ${RUN_STATUSES.join(", ")}`));
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const snapshotId = flag(args, "snapshot-id");
        const runs = Object.values(s.runs).filter((r) => r.workflowId === w.id && (!statuses.length || statuses.includes(this.runView(s, r).status)) && (!snapshotId || r.snapshotId === snapshotId) && !(Date.parse(r.startedAt ?? "") <= Date.parse(flag(args, "created-after") ?? ""))).reverse();
        const from = Number(flag(args, "cursor") ?? 0);
        const page = runs.slice(from, from + Number(limit ?? 50));
        const body = {
          data: page.map((r) => ({ runId: r.id, workflow: { id: w.id, name: w.name }, status: this.runView(s, r).status, createdAt: r.startedAt, updatedAt: r.startedAt, workflowSnapshot: { id: r.snapshotId } })),
          ...(from + page.length < runs.length ? { cursor: String(from + page.length) } : {}),
        };
        this.tick(s);
        return ok(body);
      }
      case "workflows runs steps":
      case "workflows runs entries": {
        const text = (name: string) => parsed!.flags.get(name) as string | undefined;
        const [workflowId, runId] = pos;
        if (!workflowId) return bad("command-argument value '' is invalid for argument 'workflowId'. workflowId must not be empty");
        if (!runId) return bad("command-argument value '' is invalid for argument 'runId'. runId must not be empty");
        const status = text("--status");
        const choices = key.endsWith(" steps") ? STEP_STATUSES : ENTRY_STATUSES;
        if (status !== undefined && !choices.includes(status)) return bad(invalidOption(key, "--status", status, `Allowed choices are ${choices.join(", ")}.`));
        const nodeId = text("--node-id");
        const run = Object.hasOwn(s.runs, runId) ? s.runs[runId]! : undefined;
        const page = { offset: text("--offset") ?? "0", limit: text("--limit") ?? "50" };
        const stepIds = text("--step-ids")?.split(",").map((x) => x.trim()).filter(Boolean);
        if (key === "workflows runs entries") {
          if ((nodeId === undefined) === (text("--data-list-id") === undefined)) return bad("Pass exactly one of --node-id or --data-list-id");
          if (!/^\d+$/.test(page.offset)) return bad(invalidOption(key, "--offset", page.offset, "--offset must be 0 or more"));
          if (!/^\d+$/.test(page.limit) || Number(page.limit) < 1 || Number(page.limit) > 1000) return bad(invalidOption(key, "--limit", page.limit, "--limit must be between 1 and 1000"));
        } else {
          if (parsed!.flags.has("--parent-only") && parsed!.flags.has("--entries-only")) return bad("--parent-only and --entries-only are mutually exclusive");
          if (stepIds && stepIds.length > 50) return bad("--step-ids accepts at most 50 ids");
        }
        if (!run || run.workflowId !== workflowId) return fail(6, "not_found", `No run ${runId} on workflow ${workflowId}`);
        if (!this.runRecord(run.id)) return fail(80, "twin_unsupported", `Simulated Clay does not model the steps of ${run.id}: it was made before runs recorded them. Run the row again`);
        // A run still in progress (twin-faults.ts) has started no step yet.
        const steps = this.stepsShown(s, run);
        if (key === "workflows runs entries") {
          const step = listStep(run, steps, nodeId, text("--data-list-id"));
          if (!step) return fail(6, "not_found", nodeId === undefined ? `No list ${text("--data-list-id")} in run ${run.id}` : `Node ${nodeId} has no per-item list in run ${run.id}`);
          const search = text("--search");
          return ok(entriesPage(run, step, { ...(status === undefined ? {} : { status }), ...(search === undefined ? {} : { search }), offset: Number(page.offset), limit: Number(page.limit) }));
        }
        const rows = stepRows(run, steps, parsed!.flags.has("--omit-payloads")).filter((x) =>
          (nodeId === undefined || x.nodeId === nodeId) && (status === undefined || x.status === status) && (!stepIds || stepIds.includes(x.stepId)) &&
          !(parsed!.flags.has("--parent-only") && x.stepType === "entry") && !(parsed!.flags.has("--entries-only") && x.stepType !== "entry"));
        return ok({ data: rows });
      }
      case "workflows runs export start":
      case "workflows runs export get":
      case "workflows runs export cancel": {
        const exported = (r: z.infer<typeof Run>): ExportedRun => {
          const view = this.runView(s, r);
          const record = this.runRecord(r.id);
          return { id: r.id, status: view.status, createdAt: Date.parse(r.startedAt ?? ""), ...(r.batchId ? { batchId: r.batchId } : {}), data: view.data, action: view.action, ...(record ? { record: { input: record.input, steps: this.stepsShown(s, r) } } : {}) };
        };
        return runExport(key, args, parsed!, {
          exports: s.runExports, cwd, ok, statuses: RUN_STATUSES,
          workflow: (id) => {
            const w = getWf(id);
            return "exitCode" in w ? w : { nodes: w.nodes, runs: Object.values(s.runs).reverse().filter((r) => r.workflowId === w.id).map(exported) };
          },
          run: (id) => exported(s.runs[id]!),
          newId: () => this.id(s, "ej"),
          save: () => this.save(s),
          invalid: (option, value, why) => invalidOption(key, option, value, why),
        });
      }
      case "workflows runs query run": {
        const query = parsed!.flags.get("--query");
        if (query === undefined) return bad("required option '--query <query>' not specified");
        if (!String(query).trim()) return bad(invalidOption(key, "--query", String(query), "--query must not be empty"));
        const limit = String(parsed!.flags.get("--limit") ?? "50"); // ASSUMED: the page size without --limit
        if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return bad(invalidOption(key, "--limit", limit, "--limit must be between 1 and 100"));
        const cursor = String(parsed!.flags.get("--cursor") ?? "0");
        if (!/^\d+$/.test(cursor)) return bad("--cursor is not a cursor from this query");
        let compiled: ReturnType<typeof compileRunQuery>;
        try {
          compiled = compileRunQuery(String(query), RUN_STATUSES);
        } catch (e) {
          if (e instanceof UnmodelledScope) return { exitCode: 80, stdout: "", stderr: `${JSON.stringify({ error: { code: "twin_unsupported", message: `Simulated Clay does not model ${e.message}`, retryable: false, hint: "gw clay workflows runs query reference lists what it answers" } })}\n` };
          if (e instanceof InvalidScope) return bad("--query: " + e.message);
          throw e;
        }
        const runs = Object.values(s.runs).reverse().filter((x) => compiled.test({ status: this.runView(s, x).status, createdAt: Date.parse(x.startedAt ?? ""), ...(x.batchId ? { batchId: x.batchId } : {}) }));
        if (compiled.mode === "count") return ok({ mode: "count", count: runs.length });
        const from = Number(cursor);
        const page = runs.slice(from, from + Number(limit));
        return ok({
          mode: "select",
          data: page.map((x) => {
            const view = this.runView(s, x);
            const record = this.runRecord(x.id);
            const last = this.stepsShown(s, x).filter((step) => step.status === "completed").at(-1)?.output;
            return {
              id: x.id, workflow: { id: x.workflowId }, workflowSnapshot: { id: x.snapshotId }, ...(x.triggerId ? { trigger: { id: x.triggerId } } : {}), ...(x.batchId ? { runBatch: { id: x.batchId } } : {}),
              status: view.status, startedAt: x.startedAt, endedAt: view.settled ? (x.startedAt ?? null) : null, createdAt: x.startedAt, dataCreditsUsed: view.data, actionCreditsUsed: view.action,
              // ASSUMED: what the two counts count. Here, the trigger's fields and those of the last step that ran.
              inputFieldCount: Object.keys(record?.input ?? {}).length, outputFieldCount: isObject(last) ? Object.keys(last).length : 0,
            };
          }),
          ...(from + page.length < runs.length ? { cursor: String(from + page.length) } : {}),
        });
      }
      case "workflows nodes test": {
        const sourceRun = flag(args, "source-run");
        const rawInputs = flag(args, "inputs");
        // Clay CLI 1.32: --from-here runs the node and its downstream path, from a source run's saved results.
        const fromHere = parsed?.flags.has("--from-here") ?? false;
        if (fromHere && (sourceRun === undefined || rawInputs !== undefined)) return bad("--from-here requires --source-run and cannot be used with --inputs");
        let given: Record<string, unknown> | undefined;
        if (rawInputs !== undefined) {
          let inputs: unknown;
          try {
            inputs = readInput(rawInputs, cwd);
          } catch (e) {
            return bad("--inputs: " + readFailure(rawInputs, e));
          }
          if (!isObject(inputs)) return bad("--inputs: must be a JSON object");
          given = inputs;
        }
        if (sourceRun === undefined && rawInputs === undefined) return bad("one of --source-run or --inputs is required");
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        if (sourceRun !== undefined && s.runs[sourceRun]?.workflowId !== w.id) return fail(6, "not_found", `No source run ${sourceRun} on workflow ${w.id}`);
        const source = sourceRun === undefined ? undefined : this.runRecord(sourceRun);
        const before = source?.steps.find((x) => x.nodeId === n.id && x.status !== "skipped")?.inputs;
        if (source && given && !before) return bad(`The source step has no finished inputs to override: ${n.id} did not run in ${sourceRun}. Pass --source-run or --inputs, not both`);
        // A finished step's recorded inputs are reused; --from-here and a step that never ran take the draft's current mappings.
        const typed = before && !fromHere ? { ...given } : undefined;
        if (before && !fromHere) given = { ...before, ...given };
        const est = estimate({ ...w, nodes: fromHere ? downstreamOf(w, n.id) : [n] });
        const runId = this.id(s, "wfr");
        const now = new Date().toISOString();
        const snapshotId = w.snapshots[0]?.id ?? "snap_none";
        s.runs[runId] = { id: runId, workflowId: w.id, rowId: "partial", snapshotId, startedAt: now, status: "completed", dataCreditsUsed: est.data, actionCreditsUsed: est.action, ...this.timing(s) };
        const sourceTrigger = w.triggers.find((t) => sourceRun !== undefined && t.id === s.runs[sourceRun]?.triggerId);
        const job: Job = { outputs: source && sourceTrigger ? { [sourceTrigger.nodeId]: source.input } : {}, start: { nodeId: n.id, ...(given ? { given } : {}), ...(typed ? { typed } : {}) }, saved: source?.steps ?? [] };
        if (this.followsGraph()) {
          const [ran] = runGraph(this.world(s, w, { spent: 0 }), [job], new Set(fromHere ? downstreamOf(w, n.id).map((x) => x.id) : [n.id]));
          this.recordRun(s.runs[runId]!, source?.input ?? given ?? {}, ran!, est);
        }
        return done(ok({ runId, workflow: { id: w.id, name: w.name }, status: s.runs[runId]!.status, createdAt: now, updatedAt: now, workflowSnapshot: { id: snapshotId } }));
      }
      // GW_TWIN_PUBLISH_APPROVAL=1 models a workspace that requires approval to publish: publish answers
      // approval_required, and approving the request performs the publish.
      case "approvals get": {
        if (approval) {
          const fn = approval.functionId ? s.workflows[approval.functionId] : undefined;
          return ok({ id: approval.id, action: "workflow-node-groups.publish-as-function", input: { input: { workflowId: approval.workflowId, nodeGroupId: approval.nodeGroupId } },
            decision: fn ? "approved" : null, decidedAt: approval.decidedAt ?? null, result: fn ? { status: 200, body: { result: { operation: "published", workflow: { id: fn.id, name: fn.name } } } } : null });
        }
        const m = /^aar_twinpub(.+)$/.exec(pos[0] ?? "");
        if (!m) return fail(6, "not_found", `No approval request ${pos[0]}`);
        const w = s.workflows[`wf_${m[1]}`];
        return ok({ id: pos[0], action: "workflows.publish", input: { workflowId: `wf_${m[1]}`, input: { launchSequences: false } }, decision: w?.publishedSnapshotId ? "approved" : null });
      }
      case "approvals approve": {
        const m = /^aar_twinpub(.+)$/.exec(pos[0] ?? "");
        const w = m ? s.workflows[`wf_${m[1]}`] : undefined;
        if (!w) return fail(6, "not_found", `No approval request ${pos[0]}`);
        // "Re-publishing an unchanged draft keeps its existing live version" (workflows publish --help).
        if (!w.publishedSnapshotId || w.publishedSnapshotId !== w.snapshots[0]?.id) w.versions += 1;
        w.publishedSnapshotId = w.snapshots[0]?.id ?? null;
        for (const t of w.triggers) if (t.status === "draft") t.status = "live";
        keepPublished(w);
        return done(ok({ id: pos[0], decision: "approved", result: { body: { workflow: { id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId }, publishedVersion: { id: `ver_${w.versions}`, number: w.versions } } } }));
      }
      case "workflows publish": {
        const publishName = flag(args, "name");
        if (publishName === "") return bad(invalidOption(key, "--name", "", "--name must not be empty"));
        // Clay CLI 1.32: --notes on the published version (1-2000 characters).
        const notes = parsed?.flags.get("--notes");
        if (notes === "") return bad(invalidOption(key, "--notes", "", "--notes must not be empty"));
        if (typeof notes === "string" && notes.length > 2000) return bad(invalidOption(key, "--notes", notes, "--notes must be at most 2000 characters"));
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        if (process.env.GW_TWIN_PUBLISH_APPROVAL === "1") {
          return { exitCode: 1, stdout: "", stderr: `${JSON.stringify({ error: { code: "approval_required", message: "Approval required for this action.", details: { actionApprovalRequestId: `aar_twinpub${w.id.slice(3)}` } } })}\n` };
        }
        const { errors } = validateGraph(w, (id) => !!this.savedAudience(s, id));
        if (errors.length) return fail(2, "validation_error", `Cannot publish: ${errors[0]!.message}`);
        // "Re-publishing an unchanged draft keeps its existing live version" (workflows publish --help).
        if (!w.publishedSnapshotId || w.publishedSnapshotId !== w.snapshots[0]?.id) w.versions += 1;
        w.publishedSnapshotId = w.snapshots[0]?.id ?? null;
        for (const t of w.triggers) if (t.status === "draft") t.status = "live";
        keepPublished(w);
        return done(
          ok({
            workflow: { id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId, url: `https://app.clay.com/workflows/${w.id}` },
            publishedVersion: { id: `ver_${w.versions}`, number: w.versions, name: flag(args, "name") ?? null, ...(atLeast(1, 32) ? { notes: typeof notes === "string" ? notes : null } : {}), publishedAt: new Date().toISOString() },
            sequenceLaunches: args.includes("--no-launch-sequences") ? undefined : { launched: [] },
          }),
        );
      }
      default:
        return null;
    }
  }
}
