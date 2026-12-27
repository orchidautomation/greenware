import { z } from "zod";

/**
 * Stateful twin models of the signal, schedule and workflow-alert lifecycles (clay 1.23.0 `signals`,
 * `schedules` and `workflows alerts`). Shapes, statuses and error codes follow the CLI's own `--help`:
 * ids come from the input, a new signal is Paused, pause and resume are idempotent and only accept Active or
 * Paused, a second delete is not_found, and an alert rule's revision moves with its condition.
 */

const Signal = z.object({
  id: z.string(), name: z.string(), runStatus: z.string(), type: z.string(), watchId: z.string(),
  inputs: z.record(z.string(), z.unknown()), schedule: z.string(), filter: z.unknown().nullable(),
  createdAt: z.string(), updatedAt: z.string(), lastRunAt: z.string().nullable(),
});
const Schedule = z.object({
  id: z.string(), name: z.string(), prompt: z.string(), scheduleConfig: z.record(z.string(), z.unknown()), status: z.enum(["active", "paused", "completed"]),
  permissionMode: z.enum(["tier_1", "tier_2", "tier_3"]), hasRun: z.boolean(), nextRunAt: z.string().nullable(), lastRunAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
  // The task a schedule started that is still under way: pausing the schedule leaves it running.
  currentTask: z.object({ id: z.string(), status: z.string() }).nullish(),
});
const Rule = z.object({
  id: z.string(), name: z.string(), enabled: z.boolean(), metric: z.string(), revision: z.number(),
  operator: z.string().optional(), threshold: z.number().optional(), windowMinutes: z.number().optional(), sampleFloor: z.number().optional(),
  createdAt: z.string(), updatedAt: z.string(),
});
export const Lifecycles = z.object({
  seq: z.number(),
  signals: z.record(z.string(), Signal),
  schedules: z.record(z.string(), Schedule),
  alerts: z.record(z.string(), z.record(z.string(), Rule)),
  subscribed: z.record(z.string(), z.boolean()),
});
export type Lifecycles = z.infer<typeof Lifecycles>;
export const emptyLifecycles = (): Lifecycles => ({ seq: 0, signals: {}, schedules: {}, alerts: {}, subscribed: {} });

interface Result { exitCode: number; stdout: string; stderr: string }
export interface LifecycleContext {
  life: Lifecycles;
  args: string[];
  pathLength: number;
  positionals: string[];
  flag: (name: string) => string | undefined;
  /** Parse inline JSON, a file path or stdin the way the CLI does; throws on bad JSON. */
  readInput: (raw: string | undefined) => unknown;
  ok: (v: unknown) => Result;
  fail: (exitCode: number, code: string, message: string) => Result;
  /** Signals recorded from a real workspace: listed and readable, never changed. */
  seedSignals: Array<{ id: string }>;
  workflowExists: (id: string | undefined) => boolean;
  /** Whether an audience id names a saved, unarchived audience. */
  audienceExists: (id: string) => boolean;
  now: () => string;
  /** Persist the changes (only called on success). */
  save: () => void;
}

export const LIFECYCLE_COMMANDS = new Set([
  "signals create", "signals list", "signals get", "signals update", "signals pause", "signals resume", "signals delete",
  "schedules create", "schedules list", "schedules update", "schedules delete",
  "workflows alerts create", "workflows alerts list", "workflows alerts update", "workflows alerts delete", "workflows alerts subscribe",
]);

const SIGNAL_TYPES = ["JobChange", "Promotion", "NewHire", "JobPost", "News", "PersonTopicIntent", "CompanyTopicIntent"];
const CONTACT_ONLY = new Set(["JobChange", "Promotion", "PersonTopicIntent"]);
const ACCOUNT_ONLY = new Set(["NewHire", "JobPost", "News", "CompanyTopicIntent"]);
const INTENT = new Set(["PersonTopicIntent", "CompanyTopicIntent"]);
const SCHEDULES = ["daily", "weekly", "biweekly", "monthly", "quarterly"];
const INTENT_SCHEDULES = ["quarterly", "monthly", "biweekly", "weekly"];
const PERIOD_UNITS = { daily: 1, weekly: 7, monthly: 30, quarterly: 90 } as const;
const OPERATORS = ["gt", "gte", "lt", "lte"];
const MAX_SCHEDULES = 20;
const MAX_RULES = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function twinLifecycle(key: string, c: LifecycleContext): Result {
  const { life, ok, fail } = c;
  const invalid = (m: string) => fail(2, "validation_error", m);
  const next = (prefix: string) => `${prefix}${++life.seq}`;
  const commit = (v: unknown) => { c.save(); return ok(v); };
  const [first, second] = c.positionals;
  let input: unknown;
  try {
    input = c.readInput(c.flag("input"));
  } catch (e) {
    return invalid(`--input is not valid JSON: ${(e as Error).message}`);
  }

  if (key.startsWith("signals")) {
    const signalView = (s: z.infer<typeof Signal>) => {
      const audiences = Array.isArray(s.inputs.segmentIds) ? { segmentIds: s.inputs.segmentIds, entityType: s.inputs.entityType } : null;
      return {
        id: s.id, name: s.name, runStatus: s.runStatus, signal: { id: s.watchId, type: s.type, inputs: s.inputs },
        input: { table: s.inputs.tableId ? { id: s.inputs.tableId, viewId: s.inputs.viewId } : null, audiences },
        destinationTable: { id: `t_${s.id}` },
        schedule: { id: `sch_${s.id}`, periodAmount: 1, periodUnit: s.schedule, lastRunAt: s.lastRunAt, createdAt: s.createdAt },
        filter: s.filter, error: null, lastRunAt: s.lastRunAt, createdAt: s.createdAt, updatedAt: s.updatedAt,
      };
    };
    if (key === "signals list") {
      return ok({ data: [...c.seedSignals, ...Object.values(life.signals).map((s) => { const { schedule: _s, filter: _f, error: _e, lastRunAt: _l, ...row } = signalView(s); return { ...row, signal: { id: s.watchId, type: s.type } }; })] });
    }
    if (key === "signals create") {
      const type = c.flag("type");
      if (!type || !SIGNAL_TYPES.includes(type)) return invalid(`--type must be one of ${SIGNAL_TYPES.join(", ")}`);
      if (!isObject(input)) return invalid("--input must be a JSON object");
      const inputs = input;
      const table = typeof inputs.tableId === "string" && typeof inputs.viewId === "string";
      const segments = Array.isArray(inputs.segmentIds);
      if (table === segments) return invalid("--input must name either tableId and viewId, or entityType and segmentIds");
      if (segments) {
        const entity = inputs.entityType;
        if (entity !== "ACCOUNT" && entity !== "CONTACT") return invalid("entityType must be ACCOUNT or CONTACT");
        if ((CONTACT_ONLY.has(type) && entity !== "CONTACT") || (ACCOUNT_ONLY.has(type) && entity !== "ACCOUNT")) return invalid(`${type} does not watch ${entity} records`);
        const missing = (inputs.segmentIds as unknown[]).filter((id) => id !== "ALL" && !(typeof id === "string" && c.audienceExists(id)));
        if (missing.length) return invalid(`segmentIds must name saved audiences; not found: ${missing.join(", ")}`);
      }
      const schedule = c.flag("schedule") ?? (INTENT.has(type) ? "weekly" : "monthly");
      if (!(INTENT.has(type) ? INTENT_SCHEDULES : SCHEDULES).includes(schedule)) return invalid(`--schedule ${schedule} is not accepted for ${type}`);
      let filter: unknown = null;
      try {
        filter = c.flag("filter") === undefined ? null : c.readInput(c.flag("filter"));
      } catch (e) {
        return invalid(`--filter is not valid JSON: ${(e as Error).message}`);
      }
      const now = c.now();
      const id = next("td_twin");
      const signal = { id, name: c.flag("name") ?? `Event: ${type}`, runStatus: c.args.includes("--activate") ? "Active" : "Paused", type, watchId: next("sig_twin"), inputs, schedule, filter, createdAt: now, updatedAt: now, lastRunAt: null };
      life.signals[id] = signal;
      return commit(signalView(signal));
    }
    if (!first) return invalid("triggerDefinitionId argument is required");
    const seed = c.seedSignals.find((s) => s.id === first);
    if (seed) return key === "signals get" ? ok(seed) : fail(80, "twin_unsupported", "Simulated Clay does not model changing a recorded signal");
    const signal = life.signals[first];
    if (!signal) return fail(6, "not_found", `No signal with id ${first}`);
    if (key === "signals get") return ok(signalView(signal));
    if (key === "signals delete") {
      delete life.signals[signal.id];
      return commit({ ok: true });
    }
    if (key === "signals pause" || key === "signals resume") {
      if (signal.runStatus !== "Active" && signal.runStatus !== "Paused") return invalid(`Only a signal that is Active or Paused can be paused or resumed; this one is ${signal.runStatus}`);
      signal.runStatus = key === "signals pause" ? "Paused" : "Active";
      signal.updatedAt = c.now();
      return commit(signalView(signal));
    }
    const schedule = c.flag("schedule");
    if (schedule !== undefined && !(INTENT.has(signal.type) ? INTENT_SCHEDULES : SCHEDULES).includes(schedule)) return invalid(`--schedule ${schedule} is not accepted for ${signal.type}`);
    if (c.flag("name") === undefined && schedule === undefined && c.flag("filter") === undefined && input === undefined && !c.args.includes("--clear-filter")) return invalid("Nothing to update: pass --name, --schedule, --filter, --clear-filter or --input");
    if (input !== undefined && !isObject(input)) return invalid("--input must be a JSON object");
    if (c.flag("name") !== undefined) signal.name = c.flag("name")!;
    if (schedule !== undefined) signal.schedule = schedule;
    if (c.args.includes("--clear-filter")) signal.filter = null;
    else if (c.flag("filter") !== undefined) {
      try {
        signal.filter = c.readInput(c.flag("filter"));
      } catch (e) {
        return invalid(`--filter is not valid JSON: ${(e as Error).message}`);
      }
    }
    if (isObject(input)) signal.inputs = { ...signal.inputs, ...input };
    signal.updatedAt = c.now();
    return commit(signalView(signal));
  }

  if (key.startsWith("schedules")) {
    if (key === "schedules list") return ok({ data: Object.values(life.schedules) });
    if (key === "schedules create") {
      if (!isObject(input)) return invalid("--input must be a JSON object { name?, prompt, scheduleConfig, permissionMode? }");
      const unknown = Object.keys(input).filter((k) => !["name", "prompt", "scheduleConfig", "permissionMode"].includes(k));
      if (unknown.length) return invalid(`Unknown field ${unknown.join(", ")}`);
      if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 4000) return invalid("prompt is required and holds at most 4000 characters");
      if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 120)) return invalid("name holds at most 120 characters");
      const config = scheduleConfig(input.scheduleConfig);
      if (typeof config === "string") return invalid(config);
      const mode = (input.permissionMode ?? "tier_2") as "tier_2" | "tier_3";
      if (mode !== "tier_2" && mode !== "tier_3") return invalid("permissionMode must be tier_2 or tier_3");
      if (Object.keys(life.schedules).length >= MAX_SCHEDULES) return invalid(`You have reached the ${MAX_SCHEDULES}-schedule limit`);
      const now = c.now();
      const id = uuid(++life.seq);
      const created = { id, name: (input.name as string | undefined) ?? input.prompt.slice(0, 120), prompt: input.prompt, scheduleConfig: input.scheduleConfig as Record<string, unknown>, status: "active" as const, permissionMode: mode, hasRun: false, nextRunAt: config.next, lastRunAt: null, createdAt: now, updatedAt: now };
      life.schedules[id] = created;
      return commit(scheduleView(created));
    }
    if (!first || !UUID.test(first)) return invalid("scheduleId argument is required and must be a UUID");
    const found = life.schedules[first];
    if (!found) return fail(6, "not_found", `No schedule of yours with id ${first}`);
    if (key === "schedules delete") {
      delete life.schedules[first];
      return commit({ ok: true });
    }
    if (!isObject(input) || !Object.keys(input).length) return invalid("--input must be a non-empty object");
    const unknown = Object.keys(input).filter((k) => !["name", "prompt", "scheduleConfig", "status", "permissionMode"].includes(k));
    if (unknown.length) return invalid(`Unknown field ${unknown.join(", ")}`);
    if (input.status !== undefined && !["active", "paused", "completed"].includes(input.status as string)) return invalid("status accepts active, paused or completed");
    if (input.permissionMode !== undefined && input.permissionMode !== "tier_2" && input.permissionMode !== "tier_3") return invalid("permissionMode must be tier_2 or tier_3");
    if (input.prompt !== undefined && (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 4000)) return invalid("prompt holds 1 to 4000 characters");
    let nextRun = found.nextRunAt;
    if (input.scheduleConfig !== undefined) {
      const config = scheduleConfig(input.scheduleConfig);
      if (typeof config === "string") return invalid(config);
      found.scheduleConfig = input.scheduleConfig as Record<string, unknown>;
      nextRun = config.next;
      // Clay's help: saving a cadence with a later endDate is what revives a completed schedule.
      const end = (found.scheduleConfig.value as { endDate?: unknown }).endDate;
      if (found.status === "completed" && (typeof end !== "string" || Date.parse(end) > Date.parse(c.now()))) found.status = "active";
    }
    if (typeof input.name === "string") found.name = input.name;
    if (typeof input.prompt === "string") found.prompt = input.prompt;
    if (input.permissionMode) found.permissionMode = input.permissionMode as never;
    if (input.status) found.status = input.status as never;
    found.nextRunAt = found.status === "active" ? (nextRun ?? new Date(Date.parse(c.now()) + 86_400_000).toISOString()) : null;
    found.updatedAt = c.now();
    return commit(scheduleView(found));
  }

  // workflows alerts <verb> <workflowId> [ruleId]
  if (!c.workflowExists(first)) return first ? fail(6, "not_found", `No workflow with id ${first}, or workflow alerts are not available`) : invalid("workflowId argument is required");
  const wf = first!;
  const rules = (life.alerts[wf] ??= {});
  if (key === "workflows alerts list") return ok({ data: Object.values(rules).map(ruleView(wf)) });
  if (key === "workflows alerts subscribe") {
    life.subscribed[wf] = true;
    return commit({ workflow: { id: wf }, subscribers: [{ id: "usr_demo" }], isCurrentUserSubscribed: true, hasSlackChannel: false, knockConfigured: false, emailDeliveryCadence: "immediate", slackDeliveryCadence: "immediate" });
  }
  if (key === "workflows alerts create") {
    if (!isObject(input)) return invalid("--input must be a JSON object");
    if (Object.keys(rules).length >= MAX_RULES) return invalid(`A workflow holds at most ${MAX_RULES} alert rules`);
    const rule = ruleFields(input, false);
    if (typeof rule === "string") return invalid(rule);
    const now = c.now();
    const id = next("war_twin");
    rules[id] = { id, name: rule.name!, enabled: rule.enabled ?? true, metric: rule.metric!, revision: 1, ...condition(rule), createdAt: now, updatedAt: now };
    return commit(ruleView(wf)(rules[id]!));
  }
  const rule = rules[second ?? ""];
  if (!second) return invalid("ruleId argument is required");
  if (!rule) return fail(6, "not_found", `No alert rule ${second} on ${wf}`);
  if (key === "workflows alerts delete") {
    delete rules[rule.id];
    return commit({ id: rule.id, workflow: { id: wf }, deleted: true });
  }
  if (!isObject(input) || !Object.keys(input).length) return invalid("--input must be a non-empty object");
  const patch = ruleFields(input, true);
  if (typeof patch === "string") return invalid(patch);
  const merged = { ...rule, ...patch };
  if (merged.metric === "run_error") for (const k of ["operator", "threshold", "windowMinutes", "sampleFloor"] as const) delete merged[k];
  const checked = ruleFields(merged, false);
  if (typeof checked === "string") return invalid(checked);
  const onlyName = Object.keys(patch).every((k) => k === "name");
  for (const k of ["operator", "threshold", "windowMinutes", "sampleFloor"] as const) if (!(k in merged)) delete rule[k];
  Object.assign(rule, merged, { revision: onlyName ? rule.revision : rule.revision + 1, updatedAt: c.now() });
  return commit(ruleView(wf)(rule));
}

function scheduleView(s: z.infer<typeof Schedule>) {
  return { ...s, currentTask: null };
}
function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}
function ruleView(wf: string) {
  return (r: z.infer<typeof Rule>) => ({ ...r, workflow: { id: wf } });
}

/** The recurrence the CLI documents; returns the next run time, or the reason it is invalid. */
function scheduleConfig(raw: unknown): { next: string } | string {
  if (!isObject(raw) || !isObject(raw.value)) return "scheduleConfig must be { recurrenceType, value }";
  const value = raw.value;
  if (typeof value.startDate !== "string" || Number.isNaN(Date.parse(value.startDate)) || typeof value.timezone !== "string") return "scheduleConfig.value needs an ISO startDate and an IANA timezone";
  if (raw.recurrenceType === "simple") {
    if (!(typeof value.periodUnit === "string" && value.periodUnit in PERIOD_UNITS)) return "periodUnit must be daily, weekly, monthly or quarterly";
    return { next: new Date(Date.parse(value.startDate) + PERIOD_UNITS[value.periodUnit as keyof typeof PERIOD_UNITS] * 86_400_000).toISOString() };
  }
  if (raw.recurrenceType === "custom") {
    if (!["days", "weeks", "months"].includes(value.customPeriodType as string) || !Number.isInteger(value.customPeriodInterval) || (value.customPeriodInterval as number) < 1) return "customPeriodType must be days, weeks or months with a positive customPeriodInterval";
    if (!Array.isArray(value.timesOfDay) || value.timesOfDay.length !== 1) return "timesOfDay holds exactly one HH:MM entry";
    return { next: new Date(Date.parse(value.startDate) + 86_400_000).toISOString() };
  }
  return "recurrenceType must be simple or custom";
}

type RuleFields = { name?: string; enabled?: boolean; metric?: string; operator?: string; threshold?: number; windowMinutes?: number; sampleFloor?: number };
/** Validate the documented alert-rule fields; a full rule (partial false) must also be complete for its metric. */
function ruleFields(input: Record<string, unknown>, partial: boolean): RuleFields | string {
  const allowed = ["name", "enabled", "metric", "operator", "threshold", "windowMinutes", "sampleFloor"];
  const extras = Object.keys(input).filter((k) => !allowed.includes(k) && !(!partial && ["id", "revision", "createdAt", "updatedAt", "workflow"].includes(k)));
  if (extras.length) return `Unknown field ${extras.join(", ")}`;
  const out: RuleFields = {};
  for (const k of allowed) if (k in input && input[k] !== undefined) (out as Record<string, unknown>)[k] = input[k];
  if (!partial && (typeof out.name !== "string" || !out.name || out.name.length > 80)) return "name is required and holds at most 80 characters";
  if (out.name !== undefined && (typeof out.name !== "string" || !out.name || out.name.length > 80)) return "name holds at most 80 characters";
  if (out.enabled !== undefined && typeof out.enabled !== "boolean") return "enabled must be a boolean";
  if (!partial && (typeof out.metric !== "string" || !out.metric)) return "metric is required";
  if (partial) return out;
  if (out.metric === "run_error") {
    const stray = ["operator", "threshold", "windowMinutes", "sampleFloor"].filter((k) => k in out);
    return stray.length ? `run_error takes no condition fields (${stray.join(", ")})` : out;
  }
  if (!OPERATORS.includes(out.operator as string)) return `operator must be one of ${OPERATORS.join(", ")}`;
  if (typeof out.threshold !== "number" || out.threshold < 0) return "threshold must be a non-negative number";
  if (out.operator === "gte" && out.threshold === 0) return "gte with threshold 0 would fire on every check; use gt with 0";
  if (!Number.isInteger(out.windowMinutes) || (out.windowMinutes as number) < 1) return "windowMinutes must be a positive integer";
  if (out.sampleFloor !== undefined && (!Number.isInteger(out.sampleFloor) || (out.sampleFloor as number) < 1)) return "sampleFloor must be a positive integer";
  return out;
}
function condition(r: RuleFields): Partial<RuleFields> {
  if (r.metric === "run_error") return {};
  return { operator: r.operator, threshold: r.threshold, windowMinutes: r.windowMinutes, sampleFloor: r.sampleFloor ?? 10 };
}
