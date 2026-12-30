import { loadGoLive, runModeErrors } from "./golive.ts";
import { liveAudienceDocErrors } from "./live-audience.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { decisionsText, gateDecisions, settledInClarify } from "./gate-decisions.ts";
import { personsWords } from "./open-decisions.ts";
import { humanAnswered, validateRequirements } from "./requirements.ts";
import { checkStandards, standardApplies, standardsIn, stdAssertions } from "./standards.ts";
import { checkStandardConstraints } from "./standard-constraints.ts";
import { checkDecisionConstraints } from "./decision-constraints.ts";
import { holdsRecordSamples, RECORD_SAMPLE_REFUSAL, RECORD_SAMPLE_TRIGGERS, SIGNAL_EVENT_TRIGGER, triggerTypesIn } from "../clay/triggers.ts";
import { realRowTriggerErrors, triggerOriginErrors } from "./coverage.ts";
import { triggerPlanErrors } from "./trigger-plan.ts";
import { planQueryErrors } from "./plan-queries.ts";
import { checkFieldMeanings, checkQuerySpelling, checkSettledQuestions } from "./field-meaning-checks.ts";
import { planFieldBudget, sharedFilterErrors } from "./field-budget.ts";
import { fieldFilterErrors } from "./field-filter.ts";
import { checkFieldMap } from "./fields.ts";
import { validateSegmentContract } from "./segments.ts";
import { validateSearchContract } from "./searches.ts";
import { fieldChanges } from "./kept.ts";
import { lastRound } from "./questions.ts";
import { checkContractAgainstPlan, checkContractCapabilityTags } from "./contract-plan.ts";
import { blueprintIdsIn, resolveBlueprints } from "./blueprints.ts";
import { validateBriefs } from "./briefs.ts";
import { declaredOutputs, readmeColumns } from "./result-columns.ts";
import { adviseOnCredits, costCap } from "./credits.ts";
import type { Deliverable } from "./schemas.ts";
import { join, resolve } from "node:path";
import { readable, readFile } from "./fsutil.ts";
import { foldName, saysNothing } from "./lenient.ts";
import { optOutLineErrors } from "./opt-out-lines.ts";
import { buildsFunction } from "./pipeline.ts";
import { parsePlanNodeTable, pathNodeChoices, type PathTrigger, pathTriggers, planGraph, resolvePathNode } from "./plan-graph.ts";
import { stepNamedFor } from "./suppression.ts";
import type { z } from "zod";
import { conversionErrors, WORKBOOK_FILE } from "./workbook.ts";
import { readWorkspaceFacts } from "./workspace.ts";
import { AUDIENCES_FILE, validateAudienceResolution } from "./audience-resolution.ts";
import { holdsMarker } from "./private-data.ts";
import { listValueErrors } from "./filter-lists.ts";
import { recipeCitationErrors } from "./audience-recipes.ts";
import { savedIn } from "./large-filter.ts";
import { type Applied, debtError, owedExclusions, refusedErrors } from "./audience-exclusions.ts";
import { mapIn } from "./audience-roles.ts";
import { Assertion, type AudienceResolution, AudienceResolutionSchema, AuditRecord, Breakdown, BuildRecord, Contract, type FactoryConfig, type PlanTrigger, Prereqs, QuestionsFile, RoutineContract, SnapshotRecord, type StageId, Verification, type WorkspaceFacts } from "./schemas.ts";

/** Headings each markdown artifact must contain. Prompts tell agents these exact headings. */
export const REQUIRED_HEADINGS: Record<string, string[]> = {
  "breakdown.md": ["## Job", "## Trigger", "## Inputs", "## Decisions", "## Outputs", "## Destinations", "## Unknowns", "## Blueprint match"],
  "research.md": ["## Client context", "## Existing data", "## Decision field profiles", "## Activities and signals", "## Workspace catalog", "## Prior builds", "## Corpus notes", "## Risks"],
  "spec.md": ["## Goal", "## Scope", "## Acceptance criteria", "## Out of scope", "## Assumptions"],
  "plan.md": ["## Blueprint", "## Audiences", "## Function reuse", "## Primitives", "## Graph", "## Gates", "## Risks", "## Build steps"],
  "build.md": ["## Built", "## Deviations from plan", "## Open issues"],
  "verification.md": ["## Summary", "## Assertions", "## Real records tested", "## Cost observed", "## Fix list"],
  "audit.md": ["## Credits", "## Simplify", "## Prompts", "## Style", "## Verdict"],
  "deliverables/README.md": ["## What it does", "## How it works", "## Cost", "## Runbook", "## How to change it"],
};

/** `mayBeEmpty`: headings that say all they have to by being blank. */
function checkHeadings(dir: string, file: string, errors: string[], mayBeEmpty: readonly string[] = []): void {
  const path = join(dir, file);
  if (!existsSync(path)) {
    errors.push(`${file} is missing`);
    return;
  }
  const text = readable(path);
  if (text === null) {
    errors.push(`${file} can't be read: it isn't an ordinary file`);
    return;
  }
  for (const h of REQUIRED_HEADINGS[file] ?? []) {
    const re = new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
    if (!re.test(text)) errors.push(`${file} is missing the heading "${h}"`);
    else if (!section(text, h) && !mayBeEmpty.includes(h)) errors.push(`${file}: "${h}" is empty (write "none" and why, never leave it blank)`);
  }
}

/** A Fix list with nothing under it says there is nothing to fix, which verification.json confirms: no verdict failed. */
function nothingToFix(dir: string): boolean {
  const verdicts = readOptionalJson(join(dir, "verification.json"))?.verdicts;
  return Array.isArray(verdicts) && verdicts.length > 0 && verdicts.every((v) => ["passed", "step_tested", "unverified"].includes((v as { status?: string } | null)?.status ?? ""));
}

function readOptionalJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFile(path)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** A savable cut as prereqs.json writes it: the DSL that counts it and the same cut as a filter AST. */
function audienceCutExample(entityType: unknown): string {
  const people = entityType === "people";
  const field = people ? "seniority" : "country";
  const value = people ? "VP" : "United States";
  return JSON.stringify({
    query: `count from ${people ? "people" : "companies"} where ${field} = "${value}"`,
    filter: {
      type: "GroupOp",
      combinationMode: "And",
      items: [{ type: "BinOp", key: field, dataPath: [people ? "contact_entity_field_values" : "account_entity_field_values", "field", field], operator: "Equal", value, entityType: people ? "CONTACT" : "ACCOUNT" }],
    },
  });
}

/**
 * A new audience's cut has two forms (a DSL query with its AST, or a plan field and its value), so the schema reports a
 * mistake in either only as "Invalid input". Say which part is wrong, for the form the entry was written in.
 */
function audienceFilterError(file: string, issue: z.core.$ZodIssue, raw: unknown): string | null {
  if (file !== "prereqs.json" || issue.path[0] !== "audiences" || issue.path.length !== 2 || issue.code !== "invalid_union") return null;
  const entry = (raw as { audiences: Record<string, unknown>[] }).audiences[issue.path[1] as number] ?? {};
  const { filter, query, entityType } = entry;
  const symbolic = typeof filter === "string";
  const got = (path: PropertyKey[]) => {
    const value = path.reduce<unknown>((at, key) => (at && typeof at === "object" ? (at as Record<PropertyKey, unknown>)[key] : undefined), entry);
    return value === undefined ? "it is missing" : `got ${(JSON.stringify(value) ?? String(value)).slice(0, 80)}`;
  };
  const wrong: string[] = [];
  if (symbolic && query !== undefined) wrong.push(`filter is the text ${JSON.stringify(filter)}, which can't stand beside a query`);
  else for (const i of issue.errors[symbolic ? 1 : 0] ?? []) wrong.push(`${i.path.join(".")} is wrong (${i.message.replace(/^Invalid (?:input|option|string): /, "")}; ${got(i.path)})`);
  const where = `${file}: audiences.${String(issue.path[1])}${typeof entry.name === "string" ? ` (${JSON.stringify(entry.name)})` : ""}`;
  return `${where}: ${[...new Set(wrong)].join("; ")}. Write the cut as a query and the same cut as a filter AST, e.g. ${audienceCutExample(entityType)}; only a staging, held or output audience on a field this plan creates may use "filter":"field:<field name>=<value>", with no query`;
}

function checkJson<S extends z.ZodType>(dir: string, file: string, schema: S, errors: string[]): z.infer<S> | null {
  const path = join(dir, file);
  if (!existsSync(path)) {
    errors.push(`${file} is missing`);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFile(path));
  } catch (e) {
    errors.push(`${file} is not valid JSON: ${(e as Error).message}`);
    return null;
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    for (const issue of r.error.issues) {
      errors.push(audienceFilterError(file, issue, raw) ?? `${file}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    }
    return null;
  }
  return r.data;
}

/** A function id as a plan writes it: a table function `t_…` or a workflow function `wf_…`, bare or `function:`/`workflow:` prefixed. */
const FUNCTION_ID = /\b(?:function:|workflow:)?((?:t|wf)_[A-Za-z0-9]{6,})\b/g;

/**
 * Plans name the client functions they reuse in `## Function reuse`. When the play's context holds the
 * client's function catalog, every function id there must exist in it: no invented ids. `functions list`
 * lists only callable functions, so a workflow there was published as a function; one that isn't there
 * either doesn't exist, was renamed, or was never made callable (`clay workflows groups publish-as-function`).
 */
function checkFunctionReuse(dir: string, errors: string[]): void {
  const plan = join(dir, "plan.md");
  const catalogFile = join(dir, ".greenware", "context", "client", "functions.json");
  if (!existsSync(plan) || !existsSync(catalogFile)) return;
  let known: Set<string>;
  try {
    const cat = JSON.parse(readFileSync(catalogFile, "utf8")) as { functions?: Array<{ id: string }> };
    known = new Set((cat.functions ?? []).map((x) => String(x.id).replace(/^(?:function|workflow):/, "")));
  } catch {
    return;
  }
  const body = section(readFileSync(plan, "utf8"), "## Function reuse");
  for (const id of new Set([...body.matchAll(FUNCTION_ID)].map((m) => m[1]!))) {
    if (known.has(id)) continue;
    if (id.startsWith("wf_")) {
      errors.push(
        `plan.md: "## Function reuse" names ${id}, which is not a callable workflow function in the client's function catalog (functions.json). Reuse one the catalog lists, or plan the step without it. A published workflow alone isn't callable: if it is new, a person publishes it as a function in Clay and refreshes the catalog with \`gw client functions <client>\`, then runs gw retry`,
      );
    } else errors.push(`plan.md: "## Function reuse" names ${id}, which is not in the client's function catalog (functions.json)`);
  }
}

/**
 * True when the client's last workspace refresh found Audiences unavailable on its Clay plan
 * (workspace.json `audiencesAvailable: false`, in the play's context snapshot).
 */
export function audiencesUnavailable(dir: string): boolean {
  return readWorkspaceFacts(contextWorkspace(dir))?.audiencesAvailable === false;
}

/** The play's snapshot of the client's workspace.json. Facts come only through workspace.ts, as the stage rules do. */
function contextWorkspace(dir: string): string {
  return join(dir, ".greenware", "context", "client", "workspace.json");
}

/** What Research's audience resolution is completed from and judged against: the play folder and its snapshot of the client. */
export function audienceResolutionInputs(dir: string): Parameters<typeof validateAudienceResolution> {
  return [dir, readWorkspaceFacts(contextWorkspace(dir)), standardsIn(dir), mapIn(dir)];
}

const TABLE_DESTINATION = /\bclay tables?\b|^\s*t_[A-Za-z0-9]+\s*$|\btables? rows?\b|\b(write|append|add)s? (rows )?(to|into) (a |the )?tables?\b|\b(create|provision|build) (a |the )?(new )?tables?\b/i;
/** A mention that asks for no table: a negation, the table this replaces, or one the data comes from. */
const UNASKED_TABLE = /\b(?:not|no|never|without|instead of|rather than|unlike|from|replac(?:es?|ing))\s+(?:(?:an?|any|the|their|our|existing|old|current)\s+){0,2}clay tables?\b/gi;

/**
 * True when a destination asks for a Clay table. Prose that only mentions one is not a destination (ORCHID-604), and
 * after "Run export:" a named table is where a person may put the file; writing or creating one is still caught.
 */
function asksForTable(destination: string): boolean {
  let text = destination.replace(UNASKED_TABLE, " ");
  if (/^\s*run export\b/i.test(text)) text = text.replace(/\bclay (tables?)\b/gi, "$1");
  return TABLE_DESTINATION.test(text);
}

const MANUAL_TABLE_IMPORT = /^Existing Clay table (t_[A-Za-z0-9]+) \(manual import\)$/;
/** The export every play on a plan without Audiences writes its results to (knowledge 01, "Without Audiences"). */
export const RESULTS_EXPORT = "Run export: deliverables/results.csv";
/** The node whose output the run export reads. */
export const RESULT_NODE = "[GREENWARE] result";

/** The README of a play that exports its results says which columns the file has: `gw export` writes one per field the result step returns. */
function resultColumnErrors(dir: string, readme: string): string[] {
  const build = BuildRecord.safeParse(readOptionalJson(join(dir, "build.json")));
  const node = build.success ? build.data.nodes.find((n) => n.name === RESULT_NODE) : undefined;
  if (!node) return [];
  const declared = declaredOutputs(dir, node.id);
  const named = readmeColumns(readme);
  const quoted = (columns: string[]) => columns.map((c) => `\`${c}\``).join(", ");
  const line = `Columns of \`deliverables/results.csv\`: ${quoted(declared.length ? declared : ["<column>", "<column>"])}`;
  if (!named?.length) return [`deliverables/README.md: "## Runbook" must say what is in the results file, on one line of its own: ${line}. Name what the "${RESULT_NODE}" step returns, not what the plan promised`];
  const left = declared.filter((c) => !named.includes(c));
  // Promised to the client, and in no row of the file.
  const extra = declared.length ? named.filter((c) => !declared.includes(c)) : [];
  const wrong = [...(left.length ? [`leaves out ${quoted(left)}, which the "${RESULT_NODE}" step returns`] : []), ...(extra.length ? [`names ${quoted(extra)}, which the "${RESULT_NODE}" step doesn't return`] : [])];
  return wrong.length ? [`deliverables/README.md: the line "Columns of \`deliverables/results.csv\`:" ${wrong.join(", and ")}. It should read: ${line}`] : [];
}

function checkDestinations(dir: string, destinations: string[], errors: string[]): void {
  for (const d of destinations) {
    if (asksForTable(d) && !MANUAL_TABLE_IMPORT.test(d)) {
      errors.push(`breakdown.json: destination "${d.slice(0, 60)}" is a Clay table, and workflows can't create tables or write their rows (tables are inventory only). Write "${RESULTS_EXPORT}" instead, and say under ## Unknowns that a person creates the table and imports the CSV; if the table already exists, write "Existing Clay table t_ID (manual import)" with its real id.`);
    }
  }
  if (!audiencesUnavailable(dir)) return;
  for (const d of destinations) {
    if (/^\s*audiences?\b/i.test(d)) errors.push(`breakdown.json: destination "${d.slice(0, 60)}" needs Audiences, which this client's Clay plan doesn't include (workspace.json audiencesAvailable: false). Use "${RESULTS_EXPORT}".`);
    if (/\bunresolved\b/i.test(d)) errors.push(`breakdown.json: destination "${d.slice(0, 60)}" is unresolved. Without Audiences, results go to "${RESULTS_EXPORT}" (plus any connected CRM or sequencer).`);
  }
  if (!destinations.some((d) => /run export|results\.csv/i.test(d))) errors.push(`breakdown.json: without Audiences, destinations must include "${RESULTS_EXPORT}"`);
}

/** The `prereqs.json` `external` key of a person's to-do to create a Clay table that has no id yet: `table.<name>`. */
const TABLE_TODO_KEY = /^table[.-]/;

export function tablePlanErrors(dir: string, uses: string[]): string[] {
  const errors: string[] = [];
  if (existsSync(join(dir, "breakdown.json"))) {
    const breakdown = checkJson(dir, "breakdown.json", Breakdown, errors);
    const unnamed: string[] = [];
    for (const destination of breakdown?.destinations ?? []) {
      if (!asksForTable(destination)) continue;
      const id = MANUAL_TABLE_IMPORT.exec(destination)?.[1];
      if (id) {
        if (!uses.includes(`destination:${id}`)) errors.push(`prereqs.json: "${destination}" needs a named manual import and a matching destination:t_ID in existingTables: add "destination:${id}" (the person approves it at Gate A with --allow-table destination:${id})`);
      } else unnamed.push(destination.slice(0, 80));
    }
    // A table that doesn't exist yet has no id to import into: results go to the run export and a person creates the table.
    if (unnamed.length) {
      let todos = 0;
      try {
        todos = (JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8")) as { external?: Array<{ key?: unknown }> }).external?.filter((x) => TABLE_TODO_KEY.test(String(x.key))).length ?? 0;
      } catch {
        /* the schema check reports a missing or broken prereqs.json */
      }
      if (todos < unnamed.length) {
        errors.push(`prereqs.json: the breakdown asks for results in ${unnamed.length} Clay table${unnamed.length === 1 ? "" : "s"} with no id yet (${unnamed.join("; ")}), and workflows can't create tables or write rows. Send results to the run export (deliverables/results.csv) and add one person's to-do per table to "external", e.g. {"key":"table.accounts","what":"Create the Clay table '[GREENWARE] accounts', then import deliverables/results.csv","neededBy":"after_launch"}; leave it out of existingTables. A table that already exists is named "Existing Clay table t_ID (manual import)" with destination:t_ID in existingTables.`);
      }
    }
  }
  const path = join(dir, "plan.md");
  if (existsSync(path)) {
    for (const { role, origin } of audienceTable(section(readFileSync(path, "utf8"), "## Audiences")).rows) {
      if (!/^table\b/i.test(origin)) continue;
      const id = /^table: (t_[A-Za-z0-9]+)$/.exec(origin)?.[1];
      if (role !== "source" || !id || !uses.includes(`source:${id}`)) errors.push('plan.md: a table origin must be a source row with origin "table: t_ID" (a real Clay table id) and matching "source:t_ID" in prereqs.json existingTables, e.g. | source | Closed-won table | table: t_abc123 | ~40 |');
    }
  }
  return errors;
}

/** The saved-segment ids a plan reuses: every audseg_ (or fixture seg_) id in an `## Audiences` row whose origin is `existing`. */
export function planExistingAudienceIds(planText: string): string[] {
  return [...new Set(planExistingAudiences(planText).map((a) => a.id))].sort();
}

/** A saved Clay audience id: audseg_ in a live workspace, seg_ in the twin's fixtures. */
const SAVED_SEGMENT_ID = /\b(?:audseg|seg)_[A-Za-z0-9_]+/g;

/** The saved audiences a plan reuses, with the role and expected count its row gives them. */
export function planExistingAudiences(planText: string): Array<{ id: string; role: string; expected: string }> {
  const found = new Map<string, { id: string; role: string; expected: string }>();
  for (const row of audienceTable(section(planText, "## Audiences")).rows) {
    if (audienceOrigin(row.origin) !== "existing") continue;
    for (const id of `${row.audience} ${row.origin}`.match(SAVED_SEGMENT_ID) ?? []) {
      if (!found.has(id)) found.set(id, { id, role: row.role.toLowerCase(), expected: row.expected });
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const SUPPRESSION_REF = /suppression\/([a-z0-9][a-z0-9-]*)/;

/** The factory suppression lists a plan applies: the `suppression/<name>` rows of its `## Audiences` table, and the `[GREENWARE] suppress: <name>` steps of its graph. */
export function planSuppressionLists(planText: string): string[] {
  const rows = audienceRows(section(planText, "## Audiences")).filter((l) => /^\|\s*suppression\s*\|/i.test(l));
  const steps = parsePlanNodeTable(planText)?.nodes.map((n) => stepNamedFor(n.name)) ?? [];
  return [...new Set([...rows.map((r) => SUPPRESSION_REF.exec(r)?.[1]), ...steps].filter((x): x is string => !!x))];
}

/** Without Audiences: what a play's `## Audiences` table may say instead (knowledge 01, "Without Audiences"). */
export const NO_AUDIENCE_ROLES = ["source", "suppression", "output"] as const;
export const NO_AUDIENCE_ORIGINS = ["csv", "webhook", "schedule", "search", "list", "export", "table"] as const;

export const AUDIENCE_ROLES = ["source", "suppression", "staging", "held", "output"] as const;
/** How an audience comes to exist (prompts/stages/plan.md): reuse it, filter CRM data into it, or Clay Search. */
export const AUDIENCE_ORIGINS = ["existing", "new", "net-new"] as const;

/** Origins whose records arrive with the run itself, so they sit beside saved audiences in any workspace. */
const DELIVERED_ORIGINS: readonly string[] = ["csv", "webhook", "schedule"];

/** The origin kind an Origin cell leads with, ignoring markdown emphasis; null when it names none. */
export function audienceOrigin(cell: string): (typeof AUDIENCE_ORIGINS)[number] | null {
  const m = /^[\s`*_]*(net[\s-]?new|existing|new)\b/i.exec(cell);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  return word === "existing" ? "existing" : word === "new" ? "new" : "net-new";
}

/** The field a net-new row states its reason in (prompts/stages/plan.md); {@link givesNetNewReason} reads other wordings too. */
export const NET_NEW_REASON = "why not CRM:";

const CRM = String.raw`\b(?:CRM|Salesforce|HubSpot|Attio|Pipedrive)\b`;
const NOT = String.raw`(?:\b(?:not|no|never|none|nowhere|absent|missing|outside|only|lacks?|without|cannot)\b|n['’]t\b)`;
const CRM_LACKS_IT = new RegExp(String.raw`${NOT}[^.;]*${CRM}|${CRM}[^.;]*${NOT}`, "i");
/** The CRM does hold it, or the records arrive with the run: whatever else the cell says, the row isn't a net-new search. */
const NOT_NET_NEW = new RegExp(String.raw`(?<!(?:not|n['’]t)\s)\balready\b[^.;]*${CRM}|${CRM}\s+already\b|\b(?:webhook|csv|run export|delivered)\b`, "i");

/**
 * Whether a net-new row says why the CRM doesn't already hold its records: the `why not CRM:` field, or a clause
 * anywhere in the row that says so in its own words ("the CRM only holds customers"). "Not in CRM" on its own repeats
 * the claim and gives no reason, and a row whose records are already in the CRM or arrive with the run isn't net-new.
 */
function givesNetNewReason(cells: readonly string[]): boolean {
  const fields = cells.flatMap((c) => /\bwhy not (?:in )?(?:the )?CRM\s*:\s*(.*)$/i.exec(c)?.[1] ?? []);
  if (fields.length) return fields.some((x) => !saysNothing(x));
  if (cells.some((c) => NOT_NET_NEW.test(c))) return false;
  return cells.some((cell) =>
    cell.replace(/^[\s`*_]*net[\s-]?new\b/i, "").split(/[.;](?:\s|$)/).some((clause) => CRM_LACKS_IT.test(clause) && (clause.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length >= 5));
}

/** The cells of a `## Audiences` table row; markdown escapes a literal pipe inside a cell as "\\|". */
function audienceCells(row: string): string[] {
  return row.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** The data rows of a `## Audiences` section (no header or divider). */
export function audienceRows(body: string): string[] {
  const lines = body.split("\n").map((l) => l.trim());
  const isRow = (l: string) => l.startsWith("|");
  // The table is the first one whose header starts `Role | Audience`; with no such header, the first table of the section.
  // Any other table in the section (a cut breakdown, a numbered list of tables) is the plan's own notes, never audience rows.
  let start = lines.findIndex((l) => /^\|\s*role\s*\|\s*audience\s*\|/i.test(l));
  if (start < 0) start = lines.findIndex(isRow);
  if (start < 0) return [];
  const rows: string[] = [];
  for (let i = start; i < lines.length && isRow(lines[i]!); i++) {
    const l = lines[i]!;
    if (!/^\|\s*:?-/.test(l) && !/^\|\s*role\s*\|/i.test(l)) rows.push(l);
  }
  return rows;
}

/** One row of the `## Audiences` table, its cells read by the header's column names (ORCHID-419). */
export interface AudienceRow {
  role: string;
  audience: string;
  /** `audience.<role>.<slug>`; "" when the table has no Key column or the cell is empty. */
  key: string;
  origin: string;
  expected: string;
  /** The recipe, `std:` key, candidate or reason behind the row; "" when absent. */
  justification: string;
  /** Every cell, in order, for checks that read the whole row. */
  cells: string[];
}

/** The columns a header may name, by what each header cell starts with. */
const AUDIENCE_COLUMNS: Array<[keyof Omit<AudienceRow, "cells">, RegExp]> = [
  ["role", /^role$/i],
  ["audience", /^audience$/i],
  ["key", /^key$/i],
  ["origin", /^origin$/i],
  ["expected", /^expected\b/i],
  ["justification", /^justification$/i],
];
/** The table before ORCHID-419 (and one without a header): | Role | Audience | Origin | Expected count |. */
const LEGACY_COLUMNS: Record<string, number> = { role: 0, audience: 1, origin: 2, expected: 3 };

/**
 * The `## Audiences` table, read by its header: `| Role | Audience | Key | Origin | Expected count | Justification |`
 * (ORCHID-419), or the older four columns. `keyed` says whether the header has both Key and Justification columns.
 */
export function audienceTable(body: string): { keyed: boolean; rows: AudienceRow[] } {
  const header = body.split("\n").map((l) => l.trim()).find((l) => /^\|\s*role\s*\|\s*audience\s*\|/i.test(l));
  const index: Record<string, number> = { ...LEGACY_COLUMNS };
  let keyed = false;
  if (header) {
    const names = audienceCells(header);
    const found: Record<string, number> = {};
    for (const [field, re] of AUDIENCE_COLUMNS) {
      const i = names.findIndex((n) => re.test(n.replace(/[`*_]/g, "").trim()));
      if (i >= 0) found[field] = i;
    }
    if (found.origin !== undefined) Object.assign(index, found);
    keyed = found.key !== undefined && found.justification !== undefined;
  }
  const at = (cells: string[], field: string) => (index[field] === undefined ? "" : (cells[index[field]!] ?? ""));
  const rows = audienceRows(body).map((raw) => {
    const cells = audienceCells(raw);
    return {
      role: at(cells, "role"),
      audience: at(cells, "audience"),
      key: at(cells, "key").replace(/^`|`$/g, ""),
      origin: at(cells, "origin"),
      expected: at(cells, "expected"),
      justification: at(cells, "justification"),
      cells,
    };
  });
  return { keyed, rows };
}

/** The data-plan origin kind an Origin cell leads with (csv, webhook, …), or null. */
function dataOrigin(cell: string): (typeof NO_AUDIENCE_ORIGINS)[number] | null {
  const kind = /^[\s`*_]*([a-z-]+)/i.exec(cell)?.[1]?.toLowerCase() ?? "";
  return NO_AUDIENCE_ORIGINS.includes(kind as (typeof NO_AUDIENCE_ORIGINS)[number]) ? (kind as (typeof NO_AUDIENCE_ORIGINS)[number]) : null;
}

/**
 * True when the client's snapshot shows at least one saved Audiences segment. False with no snapshot, an
 * unreadable one, or one that lists none (a workspace that was never researched, or whose Audiences are empty).
 */
function hasSavedSegments(dir: string): boolean {
  const w = readWorkspaceFacts(contextWorkspace(dir));
  return Object.values(w?.audiences ?? {}).some((a) => a.length > 0);
}

/**
 * True when the play's `## Audiences` table describes its data (csv, webhook, schedule, search, list, export or
 * table origins, knowledge 01 §1.3a) rather than Audiences: always when the client's plan lacks Audiences, and
 * otherwise whenever every row leads with a data origin and not every one is a `table:` source (valid on either
 * plan). A client with saved segments keeps the Audiences vocabulary unless a source is delivered with the run
 * (csv, webhook or schedule) and a row is the run export, which only a data table has (ORCHID-604).
 */
export function planDescribesData(dir: string): boolean {
  if (audiencesUnavailable(dir)) return true;
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return false;
  const { rows } = audienceTable(section(readFileSync(plan, "utf8"), "## Audiences"));
  const kinds = rows.map((r) => dataOrigin(r.origin));
  // A `table: t_ID` source is valid on either plan, so it never decides the vocabulary on its own.
  if (!kinds.every((k) => k !== null) || !kinds.some((k) => k !== "table")) return false;
  if (!hasSavedSegments(dir)) return true;
  return kinds.includes("export") && rows.some((r, i) => r.role.toLowerCase() === "source" && DELIVERED_ORIGINS.includes(kinds[i]!));
}

/** The origin kinds (csv, webhook, schedule, …) of a data plan's source rows; empty when it isn't a data plan. */
function planDataSourceOrigins(dir: string): string[] {
  const plan = join(dir, "plan.md");
  if (!existsSync(plan) || !planDescribesData(dir)) return [];
  return audienceTable(section(readFileSync(plan, "utf8"), "## Audiences")).rows
    .filter((r) => r.role.toLowerCase() === "source")
    .map((r) => dataOrigin(r.origin))
    .filter((k): k is (typeof NO_AUDIENCE_ORIGINS)[number] => k !== null);
}

/** The words that name a saved cut, and not the records or fields in one. */
const CUT_NOUN = String.raw`(?:audiences?|segments?|filters?|cuts?|(?:aud)?seg_\w+)\b(?!\s+(?:records?|fields?|members?|rows?|values?))`;
const CHANGE_VERB = String.raw`(?:updat|edit|chang|modif|rewrit|overwrit)\w*`;
const IN_PLACE_UPDATE = [
  String.raw`\b${CHANGE_VERB}(?:\s+(?!(?:records?|fields?|rows?|nodes?)\b)\S+){0,4}?\s+${CUT_NOUN}.{0,60}?\bin[- ]place\b`,
  String.raw`\b${CUT_NOUN}.{0,60}?\b${CHANGE_VERB}(?:\s+(?:it|them))?\s+in[- ]place\b`,
  String.raw`\bin[- ]place\s+${CHANGE_VERB}\s+(?:of|to)\s+(?:\S+\s+){0,2}?${CUT_NOUN}`,
  String.raw`\bin[- ]place\s+${CUT_NOUN}\s+${CHANGE_VERB}`,
].map((source) => new RegExp(source, "i"));
const NEGATED = /\b(?:not|never|cannot|can't|won't|don't|doesn't|isn't|no|without|instead of|rather than)\b/i;

/**
 * Nothing changes a saved audience's filter except the person's `--update-audience` at Gate A, so a plan that says it
 * will be updated in place promises a step no stage and no approval takes (ORCHID-420). The sentence is allowed only
 * when it asks for that consent, on an audience prereqs.json reviews a filter for by "id".
 */
function checkInPlaceUpdates(dir: string, errors: string[], prereqs: Prereqs | null): void {
  const reviewed = new Set((prereqs?.audiences ?? []).map((a) => a.id));
  // Not the quoted text: the planner can't take back what it wrote there, and the plan doesn't promise it.
  const texts: Array<[string, string]> = ["plan.md", "needs-ruling.md"].flatMap((file): Array<[string, string]> =>
    existsSync(join(dir, file)) ? [file === "plan.md" ? [file, readFileSync(join(dir, file), "utf8")] : ['prereqs.json "decisions"', readFileSync(join(dir, file), "utf8").replace(/^ *>.*$/gm, "")]] : []);
  for (const todo of prereqs?.external ?? []) texts.push([`prereqs.json to-do "${todo.key}"`, todo.what]);
  for (const [where, text] of texts) {
    for (const line of text.split("\n")) {
      const asked = [...line.matchAll(/--update-audience[ =`]+((?:aud)?seg_\w+)/g)].some((m) => reviewed.has(m[1]!));
      if (asked) continue;
      const claimed = line.replace(/[`*()]/g, " ").split(/(?<=[.;!?])\s+/).find((sentence) => {
        const hit = IN_PLACE_UPDATE.map((pattern) => pattern.exec(sentence)).find(Boolean);
        return !!hit && !NEGATED.test(sentence.slice(0, hit.index + hit[0].length));
      });
      if (claimed) {
        errors.push(`${where} says "${claimed.trim().slice(0, 120)}", but no stage changes a saved audience's filter, and Gate A only does when the person names it. Recreate the cut under a new audience name, or ask for the ruling: give prereqs.json "audiences" an entry with that audience's "id", current name, "query" and "filter", and write "Gate A: --update-audience <id>" on this line`);
      }
    }
  }
}

/** The `## Audiences` header plans write (ORCHID-419), and a row in it. */
export const AUDIENCE_HEADER = "| Role | Audience | Key | Origin | Expected count | Justification |";
const AUDIENCE_EXAMPLE = "| source | Closed-won accounts (audseg_…) | audience.source.closed-won | existing | ~40 | recipe closed-won |";

/** An audience key: `audience.<role>.<slug>`, the same key every play of the client gives the same cut. */
export const AUDIENCE_KEY = /^audience\.(source|suppression|staging|held|output)\.([a-z0-9][a-z0-9-]*)$/;
/** The roles whose rows must carry a key and a justification: what the play runs on and what it keeps out. */
export const BOUND_ROLES: readonly string[] = ["source", "suppression"];

/** The forms a justification cites (ORCHID-419): a recipe, a client standard, a Research candidate, or why none fits. */
const JUSTIFY_RECIPE = /\brecipe\s+`?([a-z0-9][a-z0-9._-]*)/gi;
const JUSTIFY_STD = /\bstd:([a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+)/g;
const JUSTIFY_CANDIDATE = /\bcandidate\s+`?((?:aud)?seg_[A-Za-z0-9_]+)/gi;
const JUSTIFY_REASON = /\bno candidate fits\s*:\s*\S/i;
export const JUSTIFICATION_FORMS = "`recipe <slug>`, `std:<key>`, `candidate <audience id>` (from audiences.json), or `no candidate fits: <reason>`";

/**
 * Who a plan leaves out, by the filters behind the suppression rows of plan.md and the lists it names (an audience that is
 * only in prereqs.json leaves nobody out), with the reasons it and Research
 * give for an exclusion it doesn't apply (ORCHID-746).
 */
export function planApplies(dir: string, facts: Pick<WorkspaceFacts, "audiences"> | null, prereqs: Prereqs | null): Applied {
  const plan = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
  const named = new Set(audienceTable(section(plan, "## Audiences")).rows.filter((r) => r.role.toLowerCase() === "suppression").map((r) => r.audience.replace(/^`|`$/g, "")));
  const made = (prereqs?.audiences ?? []).filter((a) => named.has(a.name) && typeof a.filter !== "string" && !savedIn(a.filter).length).map((a) => ({ entityType: a.entityType as string, filter: a.filter as unknown }));
  const reused = planExistingAudiences(plan).filter((a) => a.role === "suppression").flatMap((a) =>
    Object.entries(facts?.audiences ?? {}).flatMap(([entityType, list]) => list.filter((x) => x.id === a.id).map((x) => ({ entityType, filter: x.filter, id: x.id }))),
  );
  let research: AudienceResolution | undefined;
  try {
    research = AudienceResolutionSchema.parse(JSON.parse(readFileSync(join(dir, AUDIENCES_FILE), "utf8")));
  } catch {
    // Research writes it only for a client with saved audiences, and its own check has judged the file.
  }
  return { filters: [...made, ...reused], lists: planSuppressionLists(plan), source: research?.roles.find((r) => r.role === "source")?.mapEntry, leftIn: [...(prereqs?.leftIn ?? []), ...(research?.leftIn ?? [])] };
}

/** The candidate ids Research's audiences.json lists for a role, or null when the play has no audiences.json. */
function researchCandidates(dir: string, role: string): Set<string> | null {
  const path = join(dir, AUDIENCES_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = AudienceResolutionSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) return new Set();
    // Research resolves each exclusion as a suppression role of its own (suppression_never_contact).
    const blocks = parsed.data.roles.filter((r) => r.role === role || (role === "suppression" && r.role.startsWith("suppression_")));
    return new Set(blocks.flatMap((b) => b.candidates.map((c) => c.id)).filter((id): id is string => id !== null));
  } catch {
    return new Set();
  }
}

/**
 * Every source and suppression audience carries a stable key and the justification behind it (ORCHID-419), so the
 * second play of a client reuses the first play's decision, visibly, instead of re-deciding "the customer list". The
 * justification names a recipe, one of the client's standards, a candidate Research ranked for the role, or says why
 * no candidate fits. Staging, held and output audiences are structural: a key there is optional, but checked when
 * given. Rows that are no audience (a webhook or CSV source, a `table:` source) are not checked.
 */
function checkAudienceKeys(dir: string, keyed: boolean, rows: AudienceRow[], errors: string[], prereqs: Prereqs | null): void {
  const where = 'plan.md "## Audiences"';
  if (!keyed && rows.some((r) => BOUND_ROLES.includes(r.role.toLowerCase()))) {
    errors.push(`${where} needs Key and Justification columns: write the table as ${AUDIENCE_HEADER}, e.g. ${AUDIENCE_EXAMPLE}. Every source and suppression row carries a key (audience.<role>.<slug>, the same key every play of this client gives this cut) and a justification: ${JUSTIFICATION_FORMS}`);
    return;
  }
  const standards = new Set(standardsIn(dir).map((s) => s.key));
  const seen = new Map<string, string>();
  for (const row of rows) {
    const role = row.role.toLowerCase();
    const bound = BOUND_ROLES.includes(role);
    const label = `the ${role} row "${row.audience.slice(0, 60)}"`;
    if (!row.key) {
      if (bound) errors.push(`${where}: ${label} needs a Key, audience.${role}.<slug> (lowercase letters, digits and dashes), e.g. audience.${role}.active-customers; reuse the key an earlier play of this client gave the same cut`);
    } else {
      const m = AUDIENCE_KEY.exec(row.key);
      if (!m) errors.push(`${where}: ${label} has Key "${row.key}", which must be audience.<role>.<slug> (lowercase letters, digits and dashes), e.g. audience.${AUDIENCE_ROLES.includes(role as (typeof AUDIENCE_ROLES)[number]) ? role : "source"}.active-customers`);
      else if (m[1] !== role) errors.push(`${where}: ${label} has Key "${row.key}", whose role is ${m[1]}; a ${role} row's key starts audience.${role}.`);
      const audience = row.audience.replace(/^`|`$/g, "");
      const other = seen.get(row.key);
      if (other !== undefined && other !== row.audience) errors.push(`${where}: Key "${row.key}" names two audiences ("${other.slice(0, 40)}" and "${row.audience.slice(0, 40)}"); one key is one cut`);
      else seen.set(row.key, row.audience);
      const prereq = prereqs?.audiences.find((a) => a.name === audience);
      if (prereq?.key && prereq.key !== row.key) errors.push(`prereqs.json: audience ${JSON.stringify(audience)} has key "${prereq.key}", but its plan.md row says "${row.key}"; write the same key in both`);
    }
    if (!bound) continue;
    const j = row.justification;
    if (!j.trim()) {
      errors.push(`${where}: ${label} needs a Justification: ${JUSTIFICATION_FORMS}. A ${role} audience that neither reuses a recipe or candidate nor says why none fits is re-decided every play`);
      continue;
    }
    const cited: string[] = [];
    let refused = false;
    for (const m of j.matchAll(JUSTIFY_RECIPE)) cited.push(`recipe ${m[1]}`);
    // With a recipe store, a cited recipe must be a recorded, active one for this row (ORCHID-421).
    const recipeErrors = recipeCitationErrors(dir, role, row, label);
    if (recipeErrors.length) {
      refused = true;
      errors.push(...recipeErrors);
    }
    for (const m of j.matchAll(JUSTIFY_STD)) {
      if (standards.has(m[1]!)) cited.push(`std:${m[1]}`);
      else {
        refused = true;
        errors.push(`${where}: ${label} cites std:${m[1]}, which isn't one of this client's standards${standards.size ? ` (${[...standards].sort().join(", ")})` : " (it has none)"}`);
      }
    }
    const candidates = [...j.matchAll(JUSTIFY_CANDIDATE)].map((m) => m[1]!);
    if (candidates.length) {
      const listed = researchCandidates(dir, role);
      for (const id of candidates) {
        if (listed?.has(id)) cited.push(`candidate ${id}`);
        else {
          refused = true;
          errors.push(`${where}: ${label} cites candidate ${id}, which ${listed ? `audiences.json doesn't list for the ${role} role` : "has no audiences.json to come from (Research writes it when the client has an audience inventory)"}; cite a recipe or std: key, or say why no candidate fits`);
        }
      }
    }
    if (JUSTIFY_REASON.test(j)) cited.push("reason");
    if (!cited.length && !refused) {
      errors.push(`${where}: ${label} has Justification "${j.slice(0, 60)}", which names no recipe, standard or candidate and gives no reason; write ${JUSTIFICATION_FORMS}`);
    }
  }
}

/**
 * Plans declare the audiences they run on in `## Audiences`: role, audience, key, origin, expected count, justification.
 * Existing audiences (audseg_ ids) must exist in the client's workspace snapshot; a net-new origin (Clay
 * Search) states why the CRM doesn't already hold the cut (`why not CRM: …`).
 */
function checkAudiencePlan(dir: string, errors: string[], prereqs: Prereqs | null): void {
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return;
  const body = section(readFileSync(plan, "utf8"), "## Audiences");
  if (!body) return; // the heading check reports a missing section
  const table = audienceTable(body);
  const rows = table.rows;
  if (!rows.length) {
    errors.push(`plan.md "## Audiences" needs a table with the header ${AUDIENCE_HEADER}, e.g. ${AUDIENCE_EXAMPLE}. Only the first table is read; put any other table elsewhere in the plan`);
    return;
  }
  if (planDescribesData(dir)) {
    checkDataPlan(dir, rows, errors);
    return;
  }
  const bound: AudienceRow[] = [];
  const segments = hasSavedSegments(dir);
  let known: Set<string> | null = null;
  const facts = readWorkspaceFacts(contextWorkspace(dir));
  // A plan without Audiences leaves the list empty because it couldn't be read: there is nothing to check ids against.
  if (facts?.audiencesAvailable) {
    known = new Set(Object.values(facts.audiences).flatMap((a) => a.map((x) => x.id)));
    const res = join(dir, ".greenware", "context", "client", "resources.json");
    try {
      if (existsSync(res)) for (const r of (JSON.parse(readFileSync(res, "utf8")) as { resources?: Array<{ id: string }> }).resources ?? []) known.add(r.id);
    } catch {
      known = null;
    }
  }
  if (!rows.some((r) => r.role.toLowerCase() === "source")) errors.push('plan.md "## Audiences" has no source audience (what the workflow runs on)');
  for (const row of rows) {
    const { cells, audience, origin } = row;
    const role = row.role.toLowerCase();
    if (!AUDIENCE_ROLES.includes(role as (typeof AUDIENCE_ROLES)[number])) {
      errors.push(`plan.md "## Audiences": role "${role}" must be one of ${AUDIENCE_ROLES.join(", ")} (first cell of each row of the ${AUDIENCE_HEADER} table; a second table here is not read, so put other tables outside this section or below the first)`);
    }
    const ids = audience.match(SAVED_SEGMENT_ID) ?? [];
    for (const id of ids) {
      if (known && !known.has(id)) errors.push(`plan.md "## Audiences" names ${id}, which isn't in the workspace (workspace.json) or the factory's resources`);
    }
    // The Origin cell leads with its kind; the rest is free prose ("saved in Research", "no Clay Search needed").
    if (/^table\b/i.test(origin)) continue;
    // A webhook, CSV or schedule source sits beside saved and new audiences (ORCHID-604): it is no audience itself.
    if (role === "source" && !ids.length && DELIVERED_ORIGINS.includes(dataOrigin(origin) ?? "")) continue;
    // Nor is a saved opt-out list, which a step of the graph applies (saved-lists.ts).
    if (role === "suppression" && !ids.length && dataOrigin(origin) === "list" && SUPPRESSION_REF.test(`${audience} ${origin}`)) continue;
    const kind = audienceOrigin(origin);
    if (kind) bound.push(row);
    // With no saved segment the table may describe data instead, but only as a whole: say so.
    const alternative = segments ? "" : `; with no saved segment in this workspace, the table may instead describe the play's data, with every row's origin starting ${NO_AUDIENCE_ORIGINS.join(", ")}`;
    if (!kind) {
      errors.push(`plan.md "## Audiences": the origin of "${audience}" must start with ${AUDIENCE_ORIGINS.join(", ")} (got "${origin.slice(0, 40)}"), e.g. "existing: audseg_abc123", "new" or "net-new — ${NET_NEW_REASON} <reason>"${alternative}`);
    } else if (kind === "new" && prereqs) {
      const name = audience.replace(/^`|`$/g, "");
      const entry = prereqs.audiences.find((a) => a.name === name);
      if (!entry || ((role === "source" || role === "suppression") && !entry.query)) {
        errors.push("plan.md \"## Audiences\": the new " + role + " audience " + JSON.stringify(name) + " needs a matching prereqs.json entry (\"audiences\") with that exact name, a \"query\" (count from companies where …) and a \"filter\" AST (only new staging/held/output audiences on a field this plan creates may use \"filter\":\"field:<field name>=<value>\" with no query)");
      }
    } else if (kind === "existing" && !ids.length) {
      errors.push(`plan.md "## Audiences": the existing row "${audience.slice(0, 40)}" must name the saved audience's id in its Audience cell, e.g. | source | Closed-won accounts (audseg_abc123) | audience.source.closed-won | existing | ~40 | recipe closed-won |; Gate A reads it back and counts it`);
    } else if (kind === "net-new" && !givesNetNewReason(cells.slice(1))) {
      errors.push(`plan.md "## Audiences": the net-new row "${audience}" needs a stated reason the CRM doesn't already hold it (Audiences → Search escalation), anywhere in the row, most simply written in its Origin cell as "net-new — ${NET_NEW_REASON} <reason>", e.g. "net-new — ${NET_NEW_REASON} it only holds accounts we have already sold to"${alternative}`);
    }
  }
  checkAudienceKeys(dir, table.keyed, bound, errors, prereqs);
}

/**
 * The `## Audiences` table on a plan without Audiences: where the workflow's records come from (a CSV or
 * webhook trigger, a schedule, Find leads), which factory suppression lists it applies (each becomes a
 * `[GREENWARE] suppress: <name>` code node), and the run export it writes results to.
 */
function checkDataPlan(dir: string, rows: AudienceRow[], errors: string[]): void {
  // Why the table can't name audiences: the client's Clay plan lacks them, or the play chose to describe its data.
  const why = audiencesUnavailable(dir) ? "this client's Clay plan doesn't include" : "this plan's data table (every row names where data comes from or goes, not an audience) doesn't use";
  let source = false;
  let exported = false;
  for (const { role, audience: what, origin } of rows) {
    const r = role.toLowerCase();
    const kind = dataOrigin(origin);
    if (!NO_AUDIENCE_ROLES.includes(r as (typeof NO_AUDIENCE_ROLES)[number])) {
      errors.push(`plan.md "## Audiences": role "${role}" needs Audiences, which ${why}; use ${NO_AUDIENCE_ROLES.join(", ")} (e.g. | source | Weekly signups | csv: signups.csv | ~40 |)`);
      continue;
    }
    if (!kind) {
      errors.push(`plan.md "## Audiences": without Audiences, the origin of "${what}" must start with ${NO_AUDIENCE_ORIGINS.join(", ")} (got "${origin.slice(0, 40)}"), e.g. "search: Find leads", "csv: weekly upload", "list: suppression/customers" or "export: deliverables/results.csv"`);
      continue;
    }
    if (/audseg_/.test(what)) errors.push(`plan.md "## Audiences": "${what}" is an audience, which ${why}`);
    if (r === "source") source = true;
    if (r === "output" && kind === "export") exported = true;
    if (r === "suppression") {
      // A suppression set the trigger delivers (a webhook payload field or a CSV) is the play's own input.
      if (kind === "webhook" || kind === "csv") continue;
      // A list the client hasn't saved yet is not a flaw in the plan: the engine stops the play for a person
      // to save it (planSuppressionLists), with no agent retry. Here only the form is checked.
      if (kind !== "list") errors.push(`plan.md "## Audiences": suppression "${what}" must be a factory list (origin list, from gw client suppression: | suppression | Customers | list: suppression/customers | 900 |) or delivered with the records (origin webhook or csv)`);
      // planSuppressionLists reads the whole row, so the name may sit in the Audience or the Origin cell.
      else if (!SUPPRESSION_REF.test(`${what} ${origin}`)) errors.push(`plan.md "## Audiences": suppression "${what}" must name its list as suppression/<name>, e.g. | suppression | Customers | list: suppression/customers | 900 |`);
    }
  }
  if (!source) errors.push('plan.md "## Audiences" has no source (what the workflow runs on), e.g. | source | Weekly signups | csv: signups.csv | ~40 | (origin csv, webhook, schedule or search)');
  if (!exported) errors.push(`plan.md "## Audiences" needs an output row with origin export (the run export): | output | [GREENWARE] result | export: deliverables/results.csv | ~25 per run |. Results meant for a Clay table go here too; the table is a person's to-do in prereqs.json external (key table.<name>)`);
  const prereqs = join(dir, "prereqs.json");
  try {
    const p = JSON.parse(readFileSync(prereqs, "utf8")) as { audiences?: unknown[]; fields?: unknown[] };
    if (p.audiences?.length) errors.push(`prereqs.json: lists audiences, which ${why}; write "audiences": []`);
    if (p.fields?.length) errors.push(`prereqs.json: lists Audiences fields, which ${why}; write "fields": []`);
  } catch {
    /* the schema check reports a missing or broken prereqs.json */
  }
}

/**
 * The blueprint ids a play may name: its context snapshot's when it has one (what its stages read), else the
 * factory's set from the resolver. A play folder is `<factory>/plays/<client>/<play>`.
 */
export function blueprintIds(dir: string): string[] {
  const snapshot = join(dir, ".greenware", "context", "blueprints");
  if (existsSync(snapshot)) return blueprintIdsIn(snapshot);
  const factory = resolve(dir, "..", "..", "..");
  return resolveBlueprints(existsSync(join(factory, "factory.yaml")) ? factory : null).map((b) => b.id);
}

/** Decompose's unknowns, in order: they are cited as U1, U2, … by position. */
function breakdownUnknowns(dir: string): string[] | null {
  try {
    return Breakdown.parse(JSON.parse(readFileSync(join(dir, "breakdown.json"), "utf8"))).unknowns;
  } catch {
    return null;
  }
}

const unknownLabel = (u: string) => `"${u.length > 60 ? `${u.slice(0, 57)}...` : u}"`;

/** Every Decompose unknown must become a question (answered, assumed or asked): Clarify cites it as U<n>. */
function checkUnknownQuestions(dir: string, q: QuestionsFile, errors: string[]): void {
  const unknowns = breakdownUnknowns(dir);
  if (!unknowns) return;
  const covered = new Set(q.questions.flatMap((x) => x.unknowns ?? []));
  unknowns.forEach((u, i) => {
    if (!covered.has(`U${i + 1}`)) errors.push(`questions.json: breakdown.json unknown U${i + 1} (${unknownLabel(u)}) has no question. Add its id to "unknowns" on the question that asks or answers it, or add a question that assumes it`);
  });
  for (const x of q.questions) {
    for (const id of x.unknowns ?? []) {
      if (Number(id.slice(1)) > unknowns.length) errors.push(`questions.json: ${x.id} cites ${id}, but breakdown.json lists ${unknowns.length} unknown${unknowns.length === 1 ? "" : "s"}`);
    }
  }
}

/** Routes without Clarify (segment, search, function, routine): each unknown is settled in the spec's Assumptions, by its U<n>. */
function checkUnknownAssumptions(dir: string, errors: string[]): void {
  const spec = join(dir, "spec.md");
  if (!existsSync(spec)) return;
  const assumptions = section(readFileSync(spec, "utf8"), "## Assumptions");
  (breakdownUnknowns(dir) ?? []).forEach((u, i) => {
    if (!new RegExp(`\\bU${i + 1}\\b`).test(assumptions)) errors.push(`spec.md: "## Assumptions" must settle breakdown.json unknown U${i + 1} (${unknownLabel(u)}): write U${i + 1} and the assumption or ruling it needs at Gate A`);
  });
}

/** Every answer the person gave is binding, so the spec cites each one by its question id under Assumptions. */
function checkHumanAnswersCited(dir: string, errors: string[]): void {
  const spec = join(dir, "spec.md");
  if (!existsSync(spec) || !existsSync(join(dir, "questions.json"))) return;
  const q = checkJson(dir, "questions.json", QuestionsFile, []);
  if (!q) return;
  const assumptions = section(readFileSync(spec, "utf8"), "## Assumptions");
  for (const x of q.questions.filter(humanAnswered)) {
    if (!new RegExp(`\\b${x.id}\\b`).test(assumptions)) errors.push(`spec.md: "## Assumptions" must cite ${x.id}, which the person answered ("${x.answer!.trim().slice(0, 60)}"): write ${x.id} and how the spec applies their answer`);
  }
}

/** The spec.md heading listing the person's answers no contract assertion tests, each with why (prompts/stages/spec.md). */
export const ANSWERS_NOT_TESTED = "## Answers not tested";

/**
 * A person's Clarify answers bind the contract as they bind the spec (ORCHID-241): each answer the person typed is
 * cited by at least one assertion's `answers`, so Verify tests it and Gate B shows its verdict, or is listed under
 * ANSWERS_NOT_TESTED with the reason, which Gate A shows the person. Only the person's own answers bind (the same
 * `humanAnswered` the spec and plan citations use, standing answers included): an agent's or default answer is an
 * assumption, shown at Gate A, that nobody chose, and binding it would make Verify test defaults. An `answers`
 * entry must name a question the person answered.
 */
/**
 * Plan: contract.json still matches its schema. An assertion status outside it (the 2026-12-11 `"waived"`) gets a
 * note that a waiver is the person's decision at the gate, never a contract status.
 */
function checkPlannedContract(dir: string, errors: string[]): void {
  const found: string[] = [];
  checkJson(dir, "contract.json", Contract, found);
  if (!found.length) return;
  let ids: unknown[] = [];
  try {
    const raw = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions?: Array<{ id?: unknown }> };
    ids = (raw.assertions ?? []).map((a) => a?.id);
  } catch {
    /* not JSON: checkJson already said so */
  }
  for (const e of found) {
    // Plan edits assertions (a replan rewrites them), so those are what it answers for here, with JSON it can't parse.
    // The rest of the contract is Spec's, checked when Spec wrote it.
    if (!/^contract\.json: assertions\.\d+\./.test(e) && !/^contract\.json is not valid JSON/.test(e)) continue;
    const m = /^contract\.json: assertions\.(\d+)\.status: /.exec(e);
    if (!m) {
      errors.push(e);
      continue;
    }
    const id = typeof ids[Number(m[1])] === "string" ? (ids[Number(m[1])] as string) : `assertion ${Number(m[1]) + 1}`;
    errors.push(
      `${e} (${id}). An assertion's status is pending, claimed, passed, step_tested, failed or unverified, and only Verify changes it. A waiver is the person's call at Gate A (gw approve <play> --gate A --waive-gold "<reason>"), not a contract status: leave ${id} pending. Gate A asks the person for its records or a waiver itself`,
    );
  }
}

function checkContractAnswers(dir: string, contract: Contract, errors: string[]): void {
  const qPath = join(dir, "questions.json");
  const q = existsSync(qPath) ? checkJson(dir, "questions.json", QuestionsFile, []) : null;
  const questions = q?.questions ?? [];
  for (const a of contract.assertions) {
    for (const id of a.answers ?? []) {
      const x = questions.find((y) => y.id === id);
      if (!x) errors.push(`contract.json: ${a.id} answers ${id}, but questions.json has no ${id}; cite only questions the person answered`);
      else if (!humanAnswered(x)) errors.push(`contract.json: ${a.id} answers ${id}, but the person didn't answer ${id} (it is ${x.status}${x.answeredBy ? ` by ${x.answeredBy}` : ""}); \`answers\` cites only the person's own answers`);
    }
  }
  const specPath = join(dir, "spec.md");
  const untested = existsSync(specPath) ? section(readFileSync(specPath, "utf8"), ANSWERS_NOT_TESTED) : "";
  for (const x of questions.filter(humanAnswered)) {
    const said = x.answer!.trim().slice(0, 60);
    const by = contract.assertions.filter((a) => a.answers?.includes(x.id)).map((a) => a.id);
    const listed = untested.split("\n").filter((l) => new RegExp(`\\b${x.id}\\b`).test(l));
    if (by.length && listed.length) {
      errors.push(`spec.md lists ${x.id} under "${ANSWERS_NOT_TESTED}", but contract.json ${by.join(", ")} tests it; keep one`);
    } else if (!by.length && !listed.length) {
      errors.push(`contract.json: no assertion tests ${x.id}, which the person answered ("${said}"): add "${x.id}" to the \`answers\` of the assertion that tests it, or, if no assertion can, list ${x.id} under "${ANSWERS_NOT_TESTED}" in spec.md with the reason`);
    } else if (listed.length && !listed.some((l) => l.replace(new RegExp(`\\b${x.id}\\b`, "g"), "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").length >= 3)) {
      errors.push(`spec.md: "${ANSWERS_NOT_TESTED}" lists ${x.id} without a reason: say why no assertion can test the person's answer ("${said}")`);
    }
  }
}

/** The heading under which Plan declares where it doesn't follow a person's answer (prompts/stages/plan.md). */
export const PLAN_DEVIATIONS = "## Deviations from your answers";

/**
 * A person's Clarify answers bind Plan as they bind Spec (ORCHID-297): plan.md cites each answered question by id,
 * and an answer the plan doesn't follow is listed under PLAN_DEVIATIONS and put to the person in needs-ruling.md
 * (through prereqs.json "decisions"), so Gate A stops for their ruling. A deviation a person already ruled on (a Gate A ruling in feedback/ naming the
 * question) needs no new ruling. Citation only: whether a cited line really applies the answer is the person's to
 * check at Gate A, where each answer is shown beside the plan lines that cite it.
 */
function checkPlanAnswers(dir: string, errors: string[]): void {
  const planPath = join(dir, "plan.md");
  if (!existsSync(planPath) || !existsSync(join(dir, "questions.json"))) return;
  const q = checkJson(dir, "questions.json", QuestionsFile, []);
  if (!q) return;
  const plan = readFileSync(planPath, "utf8");
  const deviations = section(plan, PLAN_DEVIATIONS);
  const rulingPath = join(dir, "needs-ruling.md");
  const listed = gateDecisions(dir, "workflow");
  const kept = new Set(settledInClarify(dir, "workflow").map((d) => d.clarify!.id));
  // Not the planner's own text, which Greenware quotes there: only a decision asks the person about their answer.
  const asked = listed.length ? decisionsText(listed) : existsSync(rulingPath) ? readFileSync(rulingPath, "utf8").replace(/^ *>.*$/gm, "") : "";
  const feedback = join(dir, "feedback");
  const ruled = existsSync(feedback)
    ? readdirSync(feedback).filter((name) => /^gate-A-/.test(name)).map((name) => personsWords(name, readFileSync(join(feedback, name), "utf8"))).join("\n")
    : "";
  const cites = (text: string, id: string) => new RegExp(`\\b${id}\\b`).test(text);
  for (const x of q.questions.filter(humanAnswered)) {
    const said = x.answer!.trim().slice(0, 60);
    if (!cites(plan, x.id) && !cites(asked, x.id) && !kept.has(x.id)) {
      errors.push(`plan.md must cite ${x.id}, which the person answered ("${said}"): name ${x.id} where the plan applies their answer, or, if the plan doesn't follow it, list ${x.id} under "${PLAN_DEVIATIONS}" and ask for their ruling in a prereqs.json "decisions" question that names ${x.id}`);
    } else if (cites(deviations, x.id) && !cites(asked, x.id) && !cites(ruled, x.id)) {
      errors.push(`plan.md lists ${x.id} under "${PLAN_DEVIATIONS}", so a question in prereqs.json "decisions" must name ${x.id} and ask for the person's ruling (they answered "${said}"): a plan never overrides a person's answer on its own`);
    }
  }
}

/** Acceptance criteria name the contract assertion each maps to, like (A1); every id they cite must exist. */
function checkAcceptanceCriteria(dir: string, assertionIds: string[], errors: string[]): void {
  const spec = join(dir, "spec.md");
  if (!existsSync(spec)) return;
  const body = section(readFileSync(spec, "utf8"), "## Acceptance criteria");
  if (!body) return;
  const known = new Set(assertionIds);
  const cited = [...body.matchAll(/\bA\d+\b/g)].map((m) => m[0]);
  for (const id of new Set(cited)) if (!known.has(id)) errors.push(`spec.md: "## Acceptance criteria" cites ${id}, which is not in contract.json`);
  const items: string[] = [];
  for (const line of body.split("\n")) {
    if (/^\s*\d+[.)]\s/.test(line)) items.push(line);
    else if (items.length) items[items.length - 1] += " " + line;
  }
  const unmapped = items.filter((x) => !/\bA\d+\b/.test(x));
  if (!cited.length) errors.push(`spec.md: "## Acceptance criteria" must cite the contract assertion each criterion maps to, like (A1)`);
  else if (unmapped.length) errors.push(`spec.md: ${unmapped.length} acceptance criteri${unmapped.length === 1 ? "on doesn't" : "a don't"} cite a contract assertion id, like (A1): "${unmapped[0]!.trim().slice(0, 50)}"`);
}

const NAMED_TRIGGER_EDIT = 'trigger <type> "<name>" <path>: <JSON from> → <JSON to>';

/** A step named for an opt-out list, as Build names it. */
const LIST_STEP = /^\s*\[GREENWARE\]\s*suppress(?:ion)?\s*:/i;

/**
 * golive.md, when Plan writes one, is the edits Publish applies after Gate B: every line with an arrow must be one it
 * can apply, and a trigger edit must name one of the triggers the plan declares (ORCHID-431). An unnamed edit is
 * allowed only while the plan declares exactly one trigger of its type. A run mode has to go live as "live" (runModeErrors).
 */
function checkGoLive(dir: string, errors: string[], triggers: readonly PlanTrigger[]): void {
  const plan = loadGoLive(dir);
  const text = join(dir, "plan.md");
  errors.push(...(plan?.errors ?? []), ...runModeErrors(plan?.edits ?? [], existsSync(text) ? readFileSync(text, "utf8") : ""));
  if (!plan) return;
  for (const e of plan.edits) {
    if (e.target.kind === "node" && LIST_STEP.test(e.target.name)) {
      errors.push(`golive.md line ${e.line} changes "${e.target.name}", the step that holds an opt-out list, so what goes live could leave out other people than what was tested. Take that edit out: nothing about whom a workflow leaves out changes at go-live`);
    }
    if (e.target.kind !== "trigger") continue;
    const target = e.target;
    const ofType = triggers.filter((t) => t.type === target.triggerType);
    if (target.name) {
      if (!ofType.some((t) => t.name === target.name)) {
        errors.push(`golive.md line ${e.line}: the plan declares no ${target.triggerType} trigger named "${target.name}"${ofType.length ? ` (it declares ${ofType.map((t) => `"${t.name}"`).join(", ")})` : ""}; name one from prereqs.json triggers`);
      }
    } else if (ofType.length > 1) {
      errors.push(`golive.md line ${e.line} edits a trigger of type ${target.triggerType}, but the plan declares ${ofType.length} (${ofType.map((t) => `"${t.name}"`).join(", ")}); name the one it edits: \`- ${NAMED_TRIGGER_EDIT}\``);
    } else if (!ofType.length) {
      errors.push(`golive.md line ${e.line} edits a trigger of type ${target.triggerType}, but prereqs.json triggers declares none`);
    }
  }
}

/** The contract's assertion ids and tools; an unreadable contract is Spec's error, so it adds none here. */
function contractAssertions(dir: string): Array<{ id: string; tool: string; kind: Assertion["kind"] }> {
  const raw = readOptionalJson(join(dir, "contract.json"));
  if (!raw || !Array.isArray(raw.assertions)) return [];
  return raw.assertions.flatMap((a) => {
    const parsed = Assertion.safeParse(a);
    // The engine compares a cost cap with metered spend itself, so it needs no test rows.
    return parsed.success && !costCap(parsed.data.statement) ? [{ id: parsed.data.id, tool: parsed.data.tool ?? "", kind: parsed.data.kind }] : [];
  });
}

/**
 * Golden records against the plan's triggers (GitHub #161, ORCHID-431). Verify loads a standard's golden records as
 * record rows (`test-data add --rows '[{"recordId":…}]'`), which only segment triggers take: on a webhook, a CSV or a
 * schedule Clay refuses them and Verify ends with no real rows. A signal trigger refuses them too, but a person loads
 * each golden record there as a signal event (`gw test-data add --signal-event`, GitHub #196). So when no trigger the
 * plan declares can hold either, each applied standard with golden records needs its `std:` assertion to test the
 * gate logic directly (`nodes test` or `code test` with the record's fields as inputs). The plan's machine-readable
 * triggers decide; prose in plan.md is never read here. A plan that declares no trigger is refused by
 * {@link realRowTriggerErrors}.
 */
export function checkGoldenTrigger(dir: string, triggers: readonly PlanTrigger[]): string[] {
  if (!triggers.length || triggers.some((t) => holdsRecordSamples(t.type) || t.type === SIGNAL_EVENT_TRIGGER)) return [];
  const planText = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
  const errors: string[] = [];
  for (const s of standardsIn(dir)) {
    if (!s.golden.length || !standardApplies(planText, s.key)) continue;
    if (stdAssertions(dir, s.key).some((a) => /\b(nodes|code) test\b/.test(a.text))) continue;
    const golden = s.golden.map((g) => `${g.entityType} ${g.recordId}`).join(", ");
    errors.push(
      `plan.md: the trigger (${triggers.map((t) => t.type).join(", ")}) can't hold record test samples, so Verify can't load the golden records of std:${s.key} (${golden}); ` +
        `Clay refuses them ("${RECORD_SAMPLE_REFUSAL}"; only ${RECORD_SAMPLE_TRIGGERS.join(" and ")} take them). ` +
        `Add an ${RECORD_SAMPLE_TRIGGERS.join(" or ")} entry point Verify can run them on, or test the gate logic instead: ` +
        `make the std:${s.key} assertion a node test (tool "gw clay workflows nodes test <wf> <node> --inputs <file>", with each golden record's fields as inputs)`,
    );
  }
  return errors;
}

/**
 * Every contract pathNode must name a node or trigger of the plan's Graph table, checked here, before a person approves
 * the plan: Spec names them before the graph exists, and Build, which compares the same names with the draft, runs after
 * Gate A, when neither the plan nor the contract can change (ORCHID-733). A name that only one node or trigger can mean
 * passes however it is written.
 */
function checkPathNodes(dir: string, triggers: readonly PathTrigger[], errors: string[]): void {
  const planFile = join(dir, "plan.md");
  if (!existsSync(planFile) || !section(readFileSync(planFile, "utf8"), "## Graph")) return; // the heading check reports it
  const plan = planGraph(dir);
  if (!plan) {
    errors.push('plan.md: "## Graph" has no node table, so nobody can check that Build makes the graph you planned. Start the section with | Node | Type | Goes to | Who gets it |, then |---|---|---|---|, then one row per node, e.g. | Suppression check | tool | Fit score, Rejected | nobody | (— for a node that ends the run)');
    return;
  }
  const scope = { nodes: plan.graph.nodes, ...pathTriggers(dir, triggers) };
  const raw = readOptionalJson(join(dir, "contract.json"))?.assertions;
  for (const a of (Array.isArray(raw) ? raw : []) as Array<{ id?: unknown; pathNode?: unknown } | null>) {
    if (typeof a?.pathNode !== "string" || !a.pathNode.trim()) continue; // Spec's own check
    const id = String(a.id);
    const target = resolvePathNode(a.pathNode, scope);
    if (target.kind === "none" && !triggers.length && scope.triggerRows?.some((r) => foldName(r) === foldName(String(a.pathNode)))) continue; // the missing triggers are reported instead
    if (target.kind === "none") {
      errors.push(`contract.json: ${id} names pathNode ${JSON.stringify(a.pathNode)}, which no row of plan.md's "## Graph" table names. Give the node that proves ${id} exactly that name in the table, or set ${id}'s pathNode to a name the plan has: ${pathNodeChoices(scope)}`);
    } else if (target.kind === "ambiguous" && target.sharedTrigger) {
      errors.push(`contract.json: ${id}: the plan calls both a step and its trigger ${JSON.stringify(target.sharedTrigger)}. Rename one of them everywhere it appears: the numbered trigger step, workflow.mmd, prereqs.json and the Graph table`);
    } else if (target.kind === "ambiguous") {
      errors.push(`contract.json: ${id} names pathNode ${JSON.stringify(a.pathNode)}, which fits more than one of the plan's names (${target.matches.join(", ")}). Set ${id}'s pathNode to exactly one of them`);
    }
  }
}

/** Validate a stage's artifacts. Returns human-readable errors; empty means valid. Deterministic by design. */
/** `atGate`: Gate A re-checks the artifacts after Verify may have written verdicts into contract.json, so statuses other than pending are allowed. */
/** What a plan is made of. gw creates audiences from it and Build builds from it, so each value in it has to be the value itself. */
const PLAN_VALUES = ["spec.md", "contract.json", "requirements.json", "plan.md", "workflow.mmd", "prereqs.json", "golive.md", "segment.json", "search.json"] as const;

/** The plan's files that hold a mark where Greenware left a value out: a filter made of one would let through who it names. */
export function markedPlanErrors(dir: string): string[] {
  const marked = (name: string) => {
    try {
      return holdsMarker(readFileSync(join(dir, name), "utf8"));
    } catch {
      return false; // not there, or a folder: its own check says so
    }
  };
  return PLAN_VALUES.filter(marked).map((name) =>
    `${name} holds "[hidden-by-greenware: …]", which stands where Greenware left a value out of a file and is no value itself. Write what it stands for: who an audience leaves out is in .greenware/context/research/${AUDIENCES_FILE} or the client's workspace.json; for a key, say which setting in Clay has it`);
}

/** A new audience can't be made from the stand-in the audience map gives for a filter that is too large to copy (ORCHID-746). */
function copiedLarge(dir: string): string[] {
  const made = (readOptionalJson(join(dir, "prereqs.json")) as { audiences?: Array<{ name?: unknown; filter?: unknown }> } | null)?.audiences;
  return (Array.isArray(made) ? made : []).flatMap((a) => {
    const [large] = savedIn(a?.filter);
    return large ? [`prereqs.json: audience ${JSON.stringify(a.name)} has the filter of ${large.audience}, which is too large to write into a new one. Use that audience as it is: name it in a row of plan.md "## Audiences" with the origin existing, and take this one out of prereqs.json`] : [];
  });
}

/** What to say when a plan with a list is sent back: the planner reads it, with the errors. */
export const ONE_VALUE = "write one condition per value, or use ContainAny";

/** The plan's conditions that compare with a list Clay may not read as one. `own`: with the values in the list, for what is shown and not saved. */
export const listedPlanErrors = (dir: string, own = false): string[] => listValueErrors(readOptionalJson(join(dir, "prereqs.json")), own);

export function validateStage(stage: StageId, dir: string, config: FactoryConfig, play?: string, kind: Deliverable = "workflow", atGate = false): string[] {
  const errors: string[] = [];
  switch (stage) {
    case "decompose": {
      checkHeadings(dir, "breakdown.md", errors);
      const b = checkJson(dir, "breakdown.json", Breakdown, errors);
      if (b && b.requestType !== "workflow" && existsSync(join(dir, WORKBOOK_FILE))) errors.push(`breakdown.json: requestType is "${b.requestType}", but this play rebuilds a workbook (${WORKBOOK_FILE}) as a workflow: use "workflow"`);
      if (b?.requestType === "workflow") checkDestinations(dir, b.destinations, errors);
      if (b?.blueprint && !blueprintIds(dir).includes(b.blueprint)) {
        errors.push(`breakdown.json: blueprint "${b.blueprint}" has no folder under blueprints/ (available: ${blueprintIds(dir).join(", ") || "none"}). Use one of those ids exactly, or null when nothing fits`);
      }
      break;
    }
    case "clarify": {
      const q = checkJson(dir, "questions.json", QuestionsFile, errors);
      if (q) {
        checkUnknownQuestions(dir, q, errors);
        errors.push(...checkSettledQuestions(dir, q));
        const ids = q.questions.map((x) => x.id);
        if (new Set(ids).size !== ids.length) errors.push("questions.json: question ids must be unique");
        // Every P0 is asked; the per-round limit applies to the P1/P2 questions only.
        const capped = q.questions.filter((x) => x.source === "human" && x.status === "open" && x.priority !== "P0");
        if (capped.length > config.maxQuestionsPerRound) {
          errors.push(`questions.json: ${capped.length} open human questions at P1/P2; the limit per round is ${config.maxQuestionsPerRound} (P0s are always asked and don't count). Assume the rest with their defaults (source auto, status assumed, answeredBy default).`);
        }
        const before = lastRound(dir);
        const round = (before?.round ?? 0) + 1;
        if (q.round !== round) errors.push(`questions.json: round is ${q.round}; this is round ${round}`);
        for (const x of q.questions) {
          if (x.source === "auto" && x.status === "open") errors.push(`questions.json: ${x.id} is source=auto but still open; answer it or mark it human`);
          if (x.status !== "open" && !x.answer) errors.push(`questions.json: ${x.id} is ${x.status} but has no answer`);
          if (x.priority === "P0" && x.source === "auto" && x.status === "assumed") {
            errors.push(`questions.json: ${x.id} is a P0 you assumed; every P0 is asked: make it a human question (status open), or answer it from client context or Clay and say where the answer came from`);
          }
          if (x.source === "human" && x.status !== "open" && !before?.questions.some((b) => b.id === x.id && b.status !== "open")) {
            errors.push(`questions.json: ${x.id} is a human question marked ${x.status}; only the person answers those, so leave it open`);
          }
        }
        for (const b of before?.questions ?? []) {
          if (b.status === "open") continue;
          // The whole entry, whatever fields it has: an answer to one question is no answer to another (ORCHID-744).
          const now = q.questions.find((x) => x.id === b.id);
          const how = now ? fieldChanges(b, now) : "it was removed";
          if (how) errors.push(`questions.json: ${b.id} was ${b.status} by ${b.answeredBy ?? "?"} in round ${before!.round} ("${b.answer}"); keep it exactly as it was (${how}). To ask something else, add a new question with a new id`);
        }
      }
      break;
    }
    case "research":
      checkHeadings(dir, "research.md", errors);
      errors.push(...validateRequirements(dir));
      errors.push(...validateAudienceResolution(...audienceResolutionInputs(dir)));
      break;
    case "spec": {
      checkHeadings(dir, "spec.md", errors);
      checkHumanAnswersCited(dir, errors);
      if (kind !== "workflow" && existsSync(join(dir, "spec.md"))) {
        errors.push(...checkStandards(dir, readFileSync(join(dir, "spec.md"), "utf8"), "spec.md", kind === "segment" ? "segment" : kind === "one_off_search" ? "search" : "assertion"));
      }
      if (buildsFunction(kind) && existsSync(join(dir, "spec.md"))) errors.push(...optOutLineErrors(readFileSync(join(dir, "spec.md"), "utf8")));
      if (kind === "segment") {
        errors.push(...validateSegmentContract(dir), ...checkQuerySpelling(dir), ...checkFieldMeanings(dir));
        checkUnknownAssumptions(dir, errors);
        break;
      }
      if (kind === "one_off_search") {
        errors.push(...validateSearchContract(dir, config), ...checkQuerySpelling(dir), ...checkFieldMeanings(dir));
        checkUnknownAssumptions(dir, errors);
        break;
      }
      if (kind === "routine") checkJson(dir, "routine.json", RoutineContract, errors);
      errors.push(...checkContractCapabilityTags(dir));
      const c = checkJson(dir, "contract.json", Contract, errors);
      if (c) {
        const ids = c.assertions.map((a) => a.id);
        if (new Set(ids).size !== ids.length) errors.push("contract.json: assertion ids must be unique");
        if (!atGate && c.assertions.some((a) => a.status !== "pending")) errors.push("contract.json: every assertion must start as pending; only Verify may change status");
        if (kind === "workflow") for (const a of c.assertions) if (!a.pathNode && !costCap(a.statement)) errors.push(`contract.json: ${a.id} needs the planned node name (pathNode) real rows must reach`);
        if (!c.assertions.some((a) => a.kind === "holdout")) errors.push("contract.json: at least one holdout assertion is required");
        if (play && c.play !== play) errors.push(`contract.json: play is "${c.play}", but this play is "${play}"`);
        for (const a of c.assertions) if (a.kind === "holdout" && !a.threshold?.trim()) errors.push(`contract.json: holdout ${a.id} needs a threshold (the score Verify must reach, like "recall@20% >= 0.60")`);
        checkAcceptanceCriteria(dir, ids, errors);
        checkContractAnswers(dir, c, errors);
      }
      if (kind !== "workflow") checkUnknownAssumptions(dir, errors);
      break;
    }
    case "plan": {
      checkHeadings(dir, "plan.md", errors);
      checkPlanAnswers(dir, errors);
      // Plan is told to edit requirements.json; a file it breaks would hide Gate A's blocked requirements. The engine
      // also fails a Plan that deleted it (keysLeftBlockedWithoutRuling), and Gate A treats a missing one as a ruling.
      if (existsSync(join(dir, "requirements.json"))) errors.push(...validateRequirements(dir));
      checkFunctionReuse(dir, errors);
      // The planner edits contract.json on a replan (pathNode, rulings), and Gate A reads it with the same schema:
      // a value outside it must fail here and go back to the planner, not crash Gate A (ORCHID-564).
      if (existsSync(join(dir, "contract.json"))) checkPlannedContract(dir, errors);
      errors.push(...checkContractAgainstPlan(dir));
      errors.push(...planQueryErrors(dir));
      const prereqs = checkJson(dir, "prereqs.json", Prereqs, errors);
      checkAudiencePlan(dir, errors, prereqs);
      if (prereqs && existsSync(join(dir, "plan.md"))) {
        const facts = readWorkspaceFacts(contextWorkspace(dir));
        const [map, applied] = [mapIn(dir), planApplies(dir, facts, prereqs)];
        errors.push(...refusedErrors(map, applied, "The plan"), ...owedExclusions(map, applied).map((d) => debtError(d, planDescribesData(dir) ? "data plan" : "plan")));
      }
      checkInPlaceUpdates(dir, errors, prereqs);
      if (prereqs) errors.push(...sharedFilterErrors(prereqs, play), ...fieldFilterErrors(prereqs), ...checkFieldMap(dir, prereqs));
      if (prereqs?.fields.length) {
        try {
          const { fresh, total, clashes } = planFieldBudget(dir, prereqs.fields, play);
          for (const c of clashes) errors.push(`prereqs.json: field data type clash: ${c}. Reuse it with its existing type, or pick another name.`);
          if (fresh.length && total.length > config.maxNewFieldsPerPlay && !prereqs.fieldBudgetRequest) {
            errors.push(`prereqs.json: field budget ${total.length}/${config.maxNewFieldsPerPlay} (${fresh.length} proposed new: ${fresh.join(", ")}). Reuse fields, or explain the exception in fieldBudgetRequest for a human Gate A waiver.`);
          }
        } catch (e) {
          errors.push(`Cannot assess the field budget: ${(e as Error).message}`);
        }
      }
      if (prereqs) errors.push(...tablePlanErrors(dir, prereqs.existingTables));
      const planText = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
      if (prereqs) {
        // ORCHID-422: the trigger each role need produces, and a design whose triggers all lack a test dataset.
        errors.push(...triggerPlanErrors(prereqs.triggers, { dataPlan: planDescribesData(dir), sourceOrigins: planDataSourceOrigins(dir), assertions: contractAssertions(dir) }));
        // ORCHID-431: triggers are facts in prereqs.json; origins, golden records and named go-live edits read them.
        errors.push(...triggerOriginErrors(prereqs.triggers));
        errors.push(...realRowTriggerErrors(prereqs.triggers, contractAssertions(dir), { minRows: config.minRealRowsPerAssertion, proseTypes: triggerTypesIn(planText) }));
        errors.push(...checkGoldenTrigger(dir, prereqs.triggers));
        checkGoLive(dir, errors, prereqs.triggers);
        checkPathNodes(dir, prereqs.triggers, errors);
      }
      errors.push(...conversionErrors(dir, prereqs?.triggers ?? [], section(planText, "## Function reuse")));
      if (planText) {
        errors.push(...checkStandards(dir, planText, "plan.md"));
      }
      // Standards with machine-checked constraints (required input values, node order): ORCHID-295.
      errors.push(...checkStandardConstraints(dir));
      // Client decisions with the same machine-checked shapes (ORCHID-430).
      errors.push(...checkDecisionConstraints(dir));
      // A count query live Clay would refuse (ORCHID-798).
      errors.push(...checkQuerySpelling(dir));
      errors.push(...copiedLarge(dir));
      // What the client's fields mean, as a person approved it: every cut uses the same closed-won (ORCHID-763).
      errors.push(...checkFieldMeanings(dir));
      const mmd = join(dir, "workflow.mmd");
      if (!existsSync(mmd)) errors.push("workflow.mmd is missing");
      else if (!/^\s*(flowchart|graph)\s+(LR|TD|TB|RL|BT)\b/m.test(readFileSync(mmd, "utf8"))) {
        errors.push("workflow.mmd must start with a Mermaid `flowchart LR` (or TD) declaration");
      }
      break;
    }
    case "build": {
      checkHeadings(dir, "build.md", errors);
      const b = checkJson(dir, "build.json", BuildRecord, errors);
      if (b && kind === "workflow") {
        if (planDescribesData(dir) && !b.nodes.some((n) => n.name.startsWith(RESULT_NODE))) {
          errors.push(`build.json: without Audiences the workflow needs a code node named "${RESULT_NODE}" holding each run's result (the run export reads it)`);
        }
        if (existsSync(join(dir, "plan.md"))) {
          for (const list of planSuppressionLists(readFileSync(join(dir, "plan.md"), "utf8"))) {
            const nodeName = `[GREENWARE] suppress: ${list}`;
            if (!b.nodes.some((n) => n.name === nodeName && n.nodeType === "code")) {
              errors.push(`build.json: plan.md applies suppression list "${list}", so the workflow needs a code node named "${nodeName}" holding suppression/${list}.py verbatim`);
            }
          }
        }
        const prereqs = existsSync(join(dir, "prereqs.json")) ? checkJson(dir, "prereqs.json", Prereqs, errors) : null;
        for (const use of prereqs?.existingTables ?? []) {
          if (!use.startsWith("destination:")) continue;
          const name = `${RESULT_NODE} ${use.split(":")[1]}`;
          if (b.nodes.filter((n) => n.name === name && n.nodeType === "code").length !== 1) errors.push(`build.json: the manual table import needs one code node named "${name}" holding its row as a flat object`);
        }
      }
      break;
    }
    case "verify": {
      checkHeadings(dir, "verification.md", errors, nothingToFix(dir) ? ["## Fix list"] : []);
      const v = checkJson(dir, "verification.json", Verification, errors);
      const c = checkJson(dir, "contract.json", Contract, errors);
      const snap = checkJson(dir, "snapshot.json", SnapshotRecord, errors);
      if (v && c) {
        const ids = new Set(c.assertions.map((a) => a.id));
        if (new Set(v.verdicts.map((x) => x.id)).size !== v.verdicts.length) errors.push("verification.json: duplicate assertion verdict");
        for (const a of c.assertions) if (!v.verdicts.some((x) => x.id === a.id)) errors.push(`verification.json: no verdict for contract assertion ${a.id}`);
        for (const x of v.verdicts) if (!ids.has(x.id)) errors.push(`verification.json: ${x.id} is not in the contract`);
        for (const x of v.verdicts) if (x.status === "failed" && !x.fix) errors.push(`verification.json: failed ${x.id} needs a fix for the builder`);
      }
      if (v && snap && v.snapshotId !== snap.snapshotId) {
        errors.push(`verification.json: verified snapshot ${v.snapshotId}, but the draft under review is ${snap.snapshotId}`);
      }
      break;
    }
    case "audit":
      checkHeadings(dir, "audit.md", errors);
      const written = checkJson(dir, "audit.json", AuditRecord, errors);
      const audit = written && adviseOnCredits(written).audit;
      if (audit?.verdict === "pass" && audit.findings.some((x) => x.severity === "blocker")) {
        errors.push('audit.json: the verdict is "pass" but a finding is a blocker. A blocker means "changes_requested"; lower its severity only if it is not one');
      }
      if (audit?.verdict === "changes_requested" && !audit.findings.some((x) => x.severity === "blocker" || x.severity === "needs_human")) {
        errors.push('audit.json: the verdict is "changes_requested" but no finding is a blocker or needs_human. Suggestions never block: use "pass", or raise the severity of the finding that must change');
      }
      break;
    case "document": {
      checkHeadings(dir, "deliverables/README.md", errors);
      const readme = existsSync(join(dir, "deliverables", "README.md")) ? readFileSync(join(dir, "deliverables", "README.md"), "utf8") : "";
      const change = readme.split(/^## How to change it\s*$/m)[1]?.split(/^## /m)[0];
      if (change !== undefined && !/unpublish/i.test(change)) errors.push('deliverables/README.md: "## How to change it" must say the old workflow has to be unpublished in Clay: a new play never replaces it');
      const runbook = section(readme, "## Runbook");
      const published = readOptionalJson(join(dir, "published.json"));
      const workflowId = typeof published?.workflowId === "string" ? published.workflowId : null;
      if (workflowId && !runbook.includes(workflowId)) errors.push(`deliverables/README.md: "## Runbook" must name this workflow's ID (${workflowId}, from published.json), not a placeholder`);
      errors.push(...resultColumnErrors(dir, readme));
      const prereqs = readOptionalJson(join(dir, "prereqs.json"));
      for (const use of Array.isArray(prereqs?.existingTables) ? prereqs.existingTables : []) {
        const id = typeof use === "string" && use.startsWith("destination:") ? use.slice("destination:".length) : null;
        if (id && !runbook.includes(id)) errors.push(`deliverables/README.md: "## Runbook" must give table destination ${id} and its export command (gw export <client>/<play> --table ${id})`);
      }
      const ops = existsSync(join(dir, "ops.md")) ? readFileSync(join(dir, "ops.md"), "utf8") : "";
      for (const id of new Set(section(ops, "## Still live; unpublish in Clay").match(/\bwf_[A-Za-z0-9]+/g) ?? [])) {
        if (!runbook.includes(id)) errors.push(`deliverables/README.md: "## Runbook" must list ${id}, which ops.md says is still live and a person has to unpublish in Clay`);
      }
      for (const line of readme.split("\n")) {
        if (/\bgw clay\b/.test(line) && !/--client\s+\S/.test(line)) errors.push(`deliverables/README.md: every gw clay command names the client (gw clay --client <client> …), but this one doesn't: ${line.trim().slice(0, 100)}`);
      }
      const mmd = join(dir, "deliverables", "workflow.mmd");
      if (!existsSync(mmd)) errors.push("deliverables/workflow.mmd is missing");
      else if (!/^\s*(flowchart|graph)\s+(TB|TD|BT|RL|LR)\b/m.test(readFileSync(mmd, "utf8").replace(/^\s*%%.*$/gm, ""))) errors.push("deliverables/workflow.mmd must be a Mermaid flowchart (start with flowchart LR or graph TD)");
      // The role briefs (ORCHID-279): sections, a flow picture, and every field the plan writes in the admin's.
      errors.push(...validateBriefs(dir));
      // The audience the published workflow runs on, as the engine read it from Clay (ORCHID-299).
      errors.push(...liveAudienceDocErrors(dir, readme));
      break;
    }
    default:
      errors.push(`no validator for stage ${stage}`);
  }
  if (stage === "spec" || stage === "plan") errors.push(...markedPlanErrors(dir));
  if (stage === "plan") errors.push(...listedPlanErrors(dir, atGate));
  return errors;
}

/** Onboarding outputs (gw client research): the client context file and the research brief. */
export const ONBOARD_HEADINGS: Record<string, string[]> = {
  "CLAUDE.md": ["## Company", "## ICP", "## Personas", "## Systems", "## Suppression", "## Existing work in this workspace", "## Budget", "## Sources"],
  "brief.md": ["## Summary", "## Positioning", "## ICP critique", "## Signals", "## Competitors and alternatives", "## Recommended plays", "## Kickoff questions", "## Sources"],
};

/** Body text under one "## " heading (empty when the heading is absent). */
export function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.trim() === heading);
  if (i < 0) return "";
  const end = lines.findIndex((l, j) => j > i && /^## /.test(l));
  return lines.slice(i + 1, end < 0 ? undefined : end).join("\n").trim();
}

export function validateOnboarding(dir: string): string[] {
  const errors: string[] = [];
  for (const file of Object.keys(ONBOARD_HEADINGS)) {
    const before = errors.length;
    const path = join(dir, file);
    if (!existsSync(path)) {
      errors.push(`${file} is missing`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    for (const h of ONBOARD_HEADINGS[file]!) {
      const re = new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
      if (!re.test(text)) errors.push(`${file} is missing the heading "${h}"`);
    }
    if (errors.length > before) continue;
    for (const h of ONBOARD_HEADINGS[file]!) {
      if (!section(text, h)) errors.push(`${file}: "${h}" is empty (write "unknown" and why, never leave it blank)`);
    }
    if (!/https?:\/\/|clay /.test(section(text, "## Sources"))) errors.push(`${file}: "## Sources" must cite at least one URL or Clay command`);
    // Template lines like "- CRM:" with nothing after them are unfilled.
    const lines = text.split("\n");
    const blank = lines.filter((l, i) => /^\s*- [^:]{1,60}:\s*$/.test(l) && !/^\s+([-*]|\d+\.)\s/.test(lines[i + 1] ?? ""));
    if (blank.length) errors.push(`${file} has unfilled template lines: ${blank.map((l) => l.trim()).join(", ")}`);
  }
  return errors;
}
