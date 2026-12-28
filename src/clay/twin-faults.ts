import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readJson, writeJson } from "../core/fsutil.ts";
import { withTwinLock } from "./twin-store.ts";

/**
 * Twin behaviour a test or a rehearsal switches on, kept in `.greenware/twin/config.json` so every process
 * that touches the factory sees it. Counters live in the file too: "fail the second create, once" holds
 * across `gw` processes. Nothing here changes the twin unless a rule or `runTicks` is set.
 */

export const FAULT_KINDS = ["error", "timeout", "approval_required", "failed_rows", "delay", "cut_off"] as const;

const FaultRule = z.object({
  /** The Clay command path, e.g. "workflows create" or "audiences fields create". */
  command: z.string().min(1),
  /** Only calls whose arguments contain this text (e.g. a node name or a --name value). */
  match: z.string().optional(),
  /** Let this many matching calls through before the rule starts firing. */
  skip: z.number().int().min(0).default(0),
  /** How many matching calls fail once the rule fires. */
  times: z.number().int().positive().default(1),
  /**
   * error: fail with `exitCode`/`code`/`message`. timeout: exit 81, the answer Clay never sent.
   * approval_required: Clay holds the call for a person; `approvals approve` then performs it.
   * failed_rows: `workflows test-data run` exits 0 but starts no runs for some rows (`rows` ids, or the first N).
   * delay: the call succeeds after `delayMs`, so two processes' multi-call sequences overlap.
   * cut_off: the call succeeds and exits 0, and only the first half of its answer arrives.
   */
  kind: z.enum(FAULT_KINDS),
  exitCode: z.number().int().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  /** Perform the write, then report the failure: the create happened, the caller never learns. Default true for timeout. */
  commit: z.boolean().optional(),
  delayMs: z.number().int().positive().optional(),
  /**
   * approval_required: how much of a held test its request shows. Which one live Clay does isn't recorded, so nothing may
   * depend on it. `all`: its typed inputs too. `least`: only the step or the trigger. Unset: everything but the inputs.
   */
  shows: z.enum(["all", "least", "null"]).optional(),
  rows: z.union([z.number().int().positive(), z.array(z.string())]).optional(),
  seen: z.number().default(0),
  fired: z.number().default(0),
});
export type FaultRule = z.infer<typeof FaultRule>;
export type FaultSpec = Omit<z.input<typeof FaultRule>, "seen" | "fired">;

const HeldRequest = z.object({
  args: z.array(z.string()),
  cwd: z.string(),
  action: z.string(),
  workflowId: z.string().optional(),
  shows: z.enum(["all", "least", "null"]).optional(),
  decision: z.enum(["approved"]).nullable().default(null),
  result: z.unknown().optional(),
});
export type HeldRequest = z.infer<typeof HeldRequest>;

const TwinConfig = z.object({
  /** How many later reads a new workflow run stays unfinished for. 0: runs finish at once. */
  runTicks: z.number().int().min(0).optional(),
  /** What the next test-data runs cost, in order; the last one repeats. Unset: the draft's estimate, a floor when it fans out. */
  runCosts: z.array(z.object({ data: z.number(), action: z.number() })).optional(),
  /** An unfinished run already shows its cost. Off, it shows 0: Clay's help doesn't say which it does. */
  costWhileRunning: z.boolean().optional(),
  rules: z.array(FaultRule).default([]),
  requests: z.record(z.string(), HeldRequest).default({}),
  seq: z.number().default(0),
});
export type TwinConfig = z.infer<typeof TwinConfig>;

export const twinDir = (root: string) => join(root, ".greenware", "twin");
export const twinLockPath = (root: string) => join(twinDir(root), "state.lock");
const configPath = (root: string) => join(twinDir(root), "config.json");

/** Callers must hold the twin lock (every twin call does); the public setters below take it themselves. */
export function loadTwinConfig(root: string): TwinConfig {
  return existsSync(configPath(root)) ? readJson(configPath(root), TwinConfig) : TwinConfig.parse({});
}
export function saveTwinConfig(root: string, config: TwinConfig): void {
  writeJson(configPath(root), config);
}

function update(root: string, fn: (c: TwinConfig) => void): void {
  withTwinLock(twinLockPath(root), () => {
    const config = loadTwinConfig(root);
    fn(config);
    saveTwinConfig(root, config);
  });
}

/** Fail matching Clay calls from now on. Rules fire in the order they were added. */
export function injectFault(root: string, spec: FaultSpec): void {
  const rule = FaultRule.parse(spec);
  if (rule.kind === "failed_rows" && rule.command !== "workflows test-data run") throw new Error("failed_rows applies to `workflows test-data run` only");
  update(root, (c) => c.rules.push(rule));
}
export function clearFaults(root: string): void {
  update(root, (c) => {
    c.rules = [];
  });
}
/** Make workflow runs take `runTicks` later reads to finish (runs get, runs list). */
export function setRunTicks(root: string, runTicks: number | undefined): void {
  update(root, (c) => {
    c.runTicks = runTicks;
  });
}

/** Make later test-data runs cost these credits (the last repeats), shown before a run finishes when `whileRunning`. */
export function setRunCosts(root: string, runCosts: { data: number; action: number }[] | undefined, whileRunning = false): void {
  update(root, (c) => {
    c.runCosts = runCosts;
    c.costWhileRunning = whileRunning;
  });
}

/** What the run being created costs, taken off the list set above. Callers hold the twin lock. */
export function nextRunCost(root: string): { data: number; action: number } | undefined {
  const config = loadTwinConfig(root);
  if (!config.runCosts?.length) return undefined;
  const [cost, ...rest] = config.runCosts;
  if (rest.length) saveTwinConfig(root, { ...config, runCosts: rest });
  return cost;
}

/** Ticks a new run stays unfinished for: the config file, else GW_TWIN_RUN_TICKS, else none. */
export function runTicks(config: TwinConfig): number {
  const env = Number(process.env.GW_TWIN_RUN_TICKS);
  return config.runTicks ?? (Number.isInteger(env) && env > 0 ? env : 0);
}

/** The first rule that fires for this call, counted and persisted. Callers hold the twin lock. */
export function nextFault(root: string, config: TwinConfig, key: string, args: string[]): FaultRule | null {
  const text = args.join(" ");
  let hit: FaultRule | null = null;
  let counted = false;
  for (const rule of config.rules) {
    if (rule.command !== key || (rule.match !== undefined && !text.includes(rule.match))) continue;
    rule.seen += 1;
    counted = true;
    if (hit || rule.seen <= rule.skip || rule.fired >= rule.times) continue;
    rule.fired += 1;
    hit = rule;
  }
  if (counted) saveTwinConfig(root, config);
  return hit;
}

/** The error Clay's CLI would print for the rule: exit 81 for a timeout, otherwise the rule's own code. */
export function faultError(rule: FaultRule, key: string): { exitCode: number; code: string; message: string } {
  if (rule.kind === "timeout") {
    return { exitCode: 81, code: "timeout", message: rule.message ?? `\`clay ${key}\` was still running and was stopped; it may have finished in Clay` };
  }
  return { exitCode: rule.exitCode ?? 1, code: rule.code ?? "server_error", message: rule.message ?? `Injected failure for ${key}` };
}
