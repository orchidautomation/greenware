import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { clayConfigHome, clientDir, type Factory, PACKAGE_ROOT } from "../core/factory.ts";
import { appendJsonl, nowIso } from "../core/fsutil.ts";
import { type ClayClass, stageDef, webEnabledStage } from "../core/pipeline.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString, savePlay } from "../core/play.ts";
import type { ClientConfig, StageId } from "../core/schemas.ts";
import { isGateApproved } from "../core/gates.ts";
import { verifyRecord } from "../core/integrity.ts";
import { type Classified, classify } from "./classes.ts";
import { addResource, type FactoryResource, loadResources, type ResourceKind } from "./resources.ts";
import { ClayTwin } from "./twin.ts";

/** Exit codes clayx adds on top of the Clay CLI's own (0–6). */
export const EXIT_DENIED = 77;
export const EXIT_WORKSPACE = 78;
export const EXIT_BUDGET = 79;

export interface ClayCallOptions {
  factory: Factory;
  client: ClientConfig;
  /** The stage making the call, or "human" for a person at the terminal (reads, plus [GREENWARE] segments). */
  stage: StageId | "human";
  play?: PlayRef;
  mode: "live" | "twin";
  scenario?: string;
}

export interface ClayCallResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  json?: unknown;
  classified: Classified;
  denied?: string;
}

export const TWIN_DIR = join(PACKAGE_ROOT, "fixtures", "twin");

function errorEnvelope(code: string, message: string): string {
  return `${JSON.stringify({ error: { code, message } })}\n`;
}

/** People at the terminal may read, save [GREENWARE] segments and add [GREENWARE] fields; the rest needs a play stage. */
export function allowedClasses(stage: StageId | "human"): ClayClass[] {
  return stage === "human" ? ["read", "segment", "schema"] : stageDef(stage).clay;
}

/** Every audience the factory creates is named with this prefix, so a person can tell ours from theirs. */
export const SEGMENT_PREFIX = "[GREENWARE]";

/** Audiences this factory created in the client's workspace: the only ones it may update. */
export function factoryAudiences(f: Factory, client: ClientConfig): FactoryResource[] {
  return loadResources(f, client).filter((r) => r.kind === "audience");
}

/** Split the words after the command path into flag values and positionals (every audiences flag takes a value). */
function argParts(args: string[], pathLen: number): { flags: Map<string, string>; positionals: string[] } {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  const rest = args.slice(pathLen);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--") && a.includes("=")) flags.set(a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1));
    else if (a.startsWith("-")) flags.set(a, rest[++i] ?? "");
    else positionals.push(a);
  }
  return { flags, positionals };
}

/** Why a segment or schema command is refused, or null when it may run. */
function segmentDenial(o: ClayCallOptions, args: string[], path: string[]): string | null {
  const { flags, positionals } = argParts(args, path.length);
  const name = flags.get("--name");
  if (path[1] === "fields") {
    return name?.startsWith(SEGMENT_PREFIX) ? null : `fields the factory adds must be named "${SEGMENT_PREFIX} …" (got ${JSON.stringify(name ?? "")})`;
  }
  if (path[1] === "create" && !name?.startsWith(SEGMENT_PREFIX)) {
    return `audiences the factory creates must be named "${SEGMENT_PREFIX} …" (got ${JSON.stringify(name ?? "")})`;
  }
  if (path[1] === "update") {
    const id = positionals[0];
    const own = factoryAudiences(o.factory, o.client).find((a) => a.id === id);
    if (!id || !own) {
      return `audience ${id ?? "(none)"} was not created by this factory; only [GREENWARE] audiences it created may be updated`;
    }
    // A stage may only change its own play's audiences: another play's audiences can be the source or
    // suppression list of a published workflow that a person approved. People at the terminal may change any.
    if (o.stage !== "human" && own.play !== (o.play ? refString(o.play) : null)) {
      return `audience ${id} belongs to ${own.play ?? "no play (created by a person)"}; a stage may only update its own play's audiences`;
    }
    if (name !== undefined && !name.startsWith(SEGMENT_PREFIX)) return `a factory audience keeps its "${SEGMENT_PREFIX}" name prefix`;
  }
  return null;
}

function exec(args: string[], o: ClayCallOptions, timeoutMs = 120_000): { exitCode: number; stdout: string; stderr: string } {
  if (o.mode === "twin") {
    const simulated = new ClayTwin(o.factory.root).exec(args, process.cwd());
    if (simulated) return simulated;
    const key = classify(args).path.join("_") || "help";
    const scenario = o.scenario ?? process.env.GW_SCENARIO ?? "lookalikes";
    const candidates = [join(TWIN_DIR, scenario, "clay", `${key}.json`), join(TWIN_DIR, "default", "clay", `${key}.json`)];
    const hit = candidates.find((p) => existsSync(p));
    if (!hit) {
      return { exitCode: 6, stdout: "", stderr: errorEnvelope("not_found", `twin has no recording for \`clay ${key.replace(/_/g, " ")}\``) };
    }
    const rec = JSON.parse(readFileSync(hit, "utf8")) as { exitCode?: number; stdout?: unknown; stderr?: unknown };
    const code = rec.exitCode ?? 0;
    const out = rec.stdout === undefined ? "" : `${JSON.stringify(rec.stdout)}\n`;
    const err = rec.stderr === undefined ? "" : `${JSON.stringify(rec.stderr)}\n`;
    return { exitCode: code, stdout: out, stderr: err };
  }
  const bin = process.env.GW_CLAY_BIN ?? "clay";
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(o.factory, o.client) },
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024, // records get returns up to 100 full records; Node's 1 MB default is too small
  });
  if (r.error) return { exitCode: 5, stdout: "", stderr: errorEnvelope("spawn_failed", `${bin}: ${r.error.message}`) };
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function parseJson(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function workspaceIdOf(json: unknown): string | undefined {
  if (json && typeof json === "object") {
    const ws = (json as { workspace?: { id?: unknown } }).workspace;
    if (ws && typeof ws.id === "string") return ws.id;
    if (ws && typeof ws.id === "number") return String(ws.id);
  }
  return undefined;
}

/** Commands that exit 0 even when they fail; clayx turns their JSON verdict into a real failure. */
function falseSuccess(path: string[], json: unknown): string | null {
  const key = path.join(" ");
  if (key === "workflows graph validate" && json && typeof json === "object" && (json as { valid?: unknown }).valid === false) {
    return "graph validate reported valid=false";
  }
  if (key === "workflows code test" && json && typeof json === "object" && (json as { isError?: unknown }).isError === true) {
    return "code test reported isError=true";
  }
  return null;
}

function record(o: ClayCallOptions, args: string[], r: ClayCallResult): void {
  const entry = {
    ts: nowIso(),
    play: o.play ? refString(o.play) : null,
    stage: o.stage,
    mode: o.mode,
    args,
    class: r.classified.cls,
    exitCode: r.exitCode,
    denied: r.denied ?? null,
  };
  appendJsonl(join(clientDir(o.factory, o.client.id), "ledger.jsonl"), entry);
  if (o.play) {
    appendEvent(o.factory, o.play, "clay.call", { args, class: r.classified.cls, exitCode: r.exitCode, denied: r.denied }, o.stage === "human" ? undefined : o.stage);
  }
}

/** First argument value that is, or resolves to, a path outside `cwd` (inline JSON and plain words pass). */
export function unsafePathArg(args: string[], cwd: string): string | null {
  const root = realOrSelf(cwd);
  for (const a of args) {
    const values = a.startsWith("--") && a.includes("=") ? [a.slice(a.indexOf("=") + 1)] : a.startsWith("-") ? [] : [a];
    for (const v of values) {
      const t = v.trim();
      if (!t || t.startsWith("{") || t.startsWith("[")) continue;
      if (t.startsWith("/") || t.startsWith("~") || /(^|[\\/])\.\.([\\/]|$)/.test(t)) return v;
      const p = resolve(cwd, t);
      if (existsSync(p) && !isInside(root, realOrSelf(p))) return v; // e.g. a symlink out of the play folder
    }
  }
  return null;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Meter every finished run of a workflow (before spend commands), so an agent that never polls is still charged. */
/** Metering is bookkeeping: it may never hold a command up for long. Unmetered runs carry over to the next call. */
export const METER_DEADLINE_MS = 30_000;
const METER_CALL_TIMEOUT_MS = 15_000;

function meterWorkflow(o: ClayCallOptions, args: string[], path: string[]): void {
  const wf = args.slice(path.length).find((a) => /^wf_[A-Za-z0-9]+$/.test(a));
  if (!wf || !o.play) return;
  const deadline = Date.now() + METER_DEADLINE_MS;
  const list = exec(["workflows", "runs", "list", wf], o, METER_CALL_TIMEOUT_MS);
  const runs = (parseJson(list.stdout) as { data?: Array<{ runId?: string; status?: string }> } | undefined)?.data ?? [];
  const counted = new Set(loadPlay(o.factory, o.play).spend.countedRuns);
  for (const r of runs) {
    if (Date.now() > deadline) break;
    if (!r.runId || counted.has(r.runId) || !["completed", "failed", "cancelled"].includes(r.status ?? "")) continue;
    meterRun(o, ["workflows", "runs", "get"], parseJson(exec(["workflows", "runs", "get", r.runId], o, METER_CALL_TIMEOUT_MS).stdout));
  }
}

/**
 * The play's own draft workflow, from the engine-signed snapshot.json, never from agent-written files:
 * an agent that edited build.json could otherwise point approvals at someone else's workflow.
 */
function ownDraft(o: ClayCallOptions): string | undefined {
  if (!o.play) return undefined;
  const p = join(playDir(o.factory, o.play), "snapshot.json");
  if (!existsSync(p)) return undefined;
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  return verifyRecord(o.factory.root, raw) && typeof raw.workflowId === "string" ? raw.workflowId : undefined;
}

/** Meter the play's own draft before approving another test run of it. */
function meterOwnWorkflow(o: ClayCallOptions): void {
  const own = ownDraft(o);
  if (own) meterWorkflow(o, [own], []);
}

/** Add a finished run's metered credits to the play, once per run. */
function meterRun(o: ClayCallOptions, path: string[], json: unknown): void {
  if (!o.play || path.join(" ") !== "workflows runs get" || !json || typeof json !== "object") return;
  const r = json as { runId?: string; status?: string; dataCreditsUsed?: number };
  if (!r.runId || !["completed", "failed", "cancelled"].includes(r.status ?? "")) return;
  const p = loadPlay(o.factory, o.play);
  if (p.spend.countedRuns.includes(r.runId)) return;
  savePlay(o.factory, {
    ...p,
    spend: { ...p.spend, actualCredits: p.spend.actualCredits + (r.dataCreditsUsed ?? 0), countedRuns: [...p.spend.countedRuns, r.runId] },
  });
}

type Prepared = { denied: ClayCallResult } | { classified: Classified; expected: string | null; runArgs: string[] };

/** How long a passed workspace check is trusted for reads in this process (writes always re-check). */
export const WORKSPACE_CHECK_TTL_MS = 60_000;
const workspaceChecks = new Map<string, number>();

/**
 * Passed workspace checks are shared across processes too: every agent `gw clay` call is its own process,
 * so an in-memory cache alone never hits. The file lives in the factory's private .greenware folder (stage
 * agents can't read or write it) and only ever shortens reads; any non-read still checks the login.
 */
function checkCacheFile(f: Factory, key: string): string {
  return join(f.root, ".greenware", "cache", `whoami-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`);
}

function lastWorkspaceCheck(f: Factory, key: string): number {
  const mem = workspaceChecks.get(key) ?? 0;
  if (mem) return mem;
  try {
    const at = Number(readFileSync(checkCacheFile(f, key), "utf8"));
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

function rememberWorkspaceCheck(f: Factory, key: string): void {
  const now = Date.now();
  workspaceChecks.set(key, now);
  try {
    mkdirSync(join(f.root, ".greenware", "cache"), { recursive: true, mode: 0o700 });
    writeFileSync(checkCacheFile(f, key), String(now), { mode: 0o600 });
  } catch {}
}

function forgetWorkspaceCheck(f: Factory, key: string): void {
  workspaceChecks.delete(key);
  rmSync(checkCacheFile(f, key), { force: true });
}

/** Clay approval actions a Verify stage may approve: test runs of its own draft. Never publish or launch. */
export const TEST_RUN_ACTIONS = new Set([
  "workflows.test-data.run",
  "workflows.runs.test",
  "workflows.run",
  "workflows.nodes.test",
  "workflows.code.test",
  "workflows.actions.test",
]);

/**
 * Clay asks for approval before a test run spends credits. Verify may approve such a request itself when
 * it is a pending test run of this play's own, unpublished draft workflow. It's then metered as spend
 * (budget cap applies). Anything else stays gated. `--always-allow` (a standing rule) is never allowed.
 */
function approvalDenial(o: ClayCallOptions, args: string[], path: string[]): string | null {
  if ((o.stage !== "verify" && o.stage !== "publish") || !o.play) {
    return "only a play's Verify stage (test runs of its own draft) or Publish stage (publishing the Gate B-approved draft) may approve Clay requests";
  }
  const { flags, positionals } = argParts(args, path.length);
  if (flags.has("--always-allow") || args.includes("--always-allow")) return "standing rules (--always-allow) are for a person to save, never the factory";
  const id = positionals[0];
  if (!id || !/^aar_[A-Za-z0-9]+$/.test(id)) return "approve needs one approval request id (aar_…)";
  const own = ownDraft(o);
  if (!own) return "this play has no engine-recorded draft (signed snapshot.json) to test";
  // Confirm the login before reading anything the decision depends on.
  const who = workspaceIdOf(parseJson(exec(["whoami"], o, 30_000).stdout));
  if (!o.client.clayWorkspaceId || who !== o.client.clayWorkspaceId) return `workspace check failed: expected ${o.client.clayWorkspaceId ?? "(unpinned)"}, got ${who ?? "unknown"}`;
  const req = parseJson(exec(["approvals", "get", id], o, 30_000).stdout) as
    | { action?: string; decision?: string | null; input?: { workflowId?: string }; workspace?: { id?: unknown } }
    | undefined;
  if (!req?.action) return `approval request ${id} could not be read`;
  if (req.decision) return `approval request ${id} is already ${req.decision}`;
  if (o.stage === "publish") {
    // The person's Gate B approval of this exact draft is the consent; the Publish stage checked the
    // snapshot is unchanged right before asking Clay to publish.
    if (req.action !== "workflows.publish") return `approval request ${id} is ${req.action}; the Publish stage only approves publishing its own draft`;
    if (!isGateApproved(o.factory, o.play, "B")) return "Gate B is not approved for the current artifacts";
    const input = (req as { input?: { input?: Record<string, unknown> } }).input?.input ?? {};
    if (input.launchSequences === true) return `approval request ${id} would launch draft sequences; publish with --no-launch-sequences only`;
  } else if (!TEST_RUN_ACTIONS.has(req.action)) return `approval request ${id} is ${req.action}, not a test run; a person decides it in Clay`;
  if (req.input?.workflowId !== own) return `approval request ${id} is for ${req.input?.workflowId ?? "another resource"}, not this play's draft ${own}`;
  if (o.stage === "verify") {
    const wf = parseJson(exec(["workflows", "get", own], o, 30_000).stdout) as { publishedSnapshotId?: string | null } | undefined;
    if (!wf || wf.publishedSnapshotId) return `workflow ${own} is published or unreadable; test approvals are for unpublished drafts only`;
  }
  return null;
}

/** Reads that return record contents (people, companies, rows, run inputs): denied to web-enabled stages. */
export const RECORD_CONTENT_READS = [
  "audiences records get",
  "audiences activities get",
  "audiences activities list",
  "audiences activities search",
  "tables rows",
  "tables query",
  "workflows runs get",
  "workflows runs steps",
  "workflows runs export",
  "workflows runs query",
  "workflows test-data list",
  "routines runs get",
  "searches query-mode run",
];

/** Every guard that runs before the CLI does. Shared by clayx and clayxReads so they can't drift. */
function prepare(args: string[], o: ClayCallOptions): Prepared {
  let classified = classify(args);
  if (classified.path.join(" ") === "approvals approve" && classified.reason !== "help") {
    const why = approvalDenial(o, args, classified.path);
    if (why) {
      return { denied: { exitCode: EXIT_DENIED, stdout: "", stderr: errorEnvelope("approval_denied", why), classified, denied: why } };
    }
    classified =
      o.stage === "publish"
        ? { cls: "gated", path: classified.path, reason: "approves publishing the Gate B-approved draft" }
        : { cls: "spend", path: classified.path, reason: "approves a test run of this play's own draft (spends credits)" };
  }
  const allowed = allowedClasses(o.stage);
  const deny = (exitCode: number, code: string, msg: string): Prepared => ({
    denied: { exitCode, stdout: "", stderr: errorEnvelope(code, msg), classified, denied: msg },
  });

  // Stage agents may not point the CLI at files outside their play folder (--input/--inputs/--file read a
  // path and upload it to Clay). Mirrors the path rule in Clay's own approve-cli.sh hook.
  if (o.stage !== "human") {
    const bad = unsafePathArg(args, process.cwd());
    if (bad) return deny(EXIT_DENIED, "path_outside_play", `argument ${JSON.stringify(bad.slice(0, 80))} points outside the play folder; use a relative path inside it`);
  }

  // A stage with web tools must not read record contents: it could send client data out through them.
  if (o.stage !== "human" && webEnabledStage(o.factory.config, o.stage) && RECORD_CONTENT_READS.some((p) => classified.path.join(" ").startsWith(p))) {
    return deny(
      EXIT_DENIED,
      "record_read_denied",
      `stage ${o.stage} has web tools, so it can't read record contents ("clay ${classified.path.join(" ")}"); size cuts with "audiences records search-count" or "search-ids", and leave record reads to Build and Verify`,
    );
  }

  if (!allowed.includes(classified.cls)) {
    return deny(
      EXIT_DENIED,
      "stage_permission_denied",
      `stage ${o.stage} may run ${allowed.join("/") || "no"} Clay commands; \`clay ${classified.path.join(" ")}\` is ${classified.cls} (${classified.reason})`,
    );
  }

  // One client = one Clay login = one workspace. Non-read commands require a pinned workspace.
  const expected = o.client.clayWorkspaceId;
  if (!expected && classified.cls !== "read") {
    return deny(EXIT_WORKSPACE, "workspace_unpinned", `client ${o.client.id} has no clayWorkspaceId pinned; set it in client.yaml before any non-read Clay command`);
  }
  if (expected && !(classified.path.length === 1 && classified.path[0] === "whoami")) {
    // Reads may reuse a recent pass in this process (every response's workspace is still checked below);
    // anything that changes Clay checks the login every time.
    const key = `${clayConfigHome(o.factory, o.client)}|${expected}|${o.mode}`;
    const fresh = classified.cls === "read" && lastWorkspaceCheck(o.factory, key) > Date.now() - WORKSPACE_CHECK_TTL_MS;
    if (!fresh) {
      const who = exec(["whoami"], o);
      const actual = workspaceIdOf(parseJson(who.stdout));
      if (who.exitCode !== 0 || actual !== expected) {
        forgetWorkspaceCheck(o.factory, key);
        return deny(EXIT_WORKSPACE, "workspace_mismatch", `workspace check failed: client ${o.client.id} expects ${expected}, Clay login resolves to ${actual ?? "unknown"}`);
      }
      rememberWorkspaceCheck(o.factory, key);
    }
  }

  if (classified.cls === "segment" || classified.cls === "schema") {
    const why = segmentDenial(o, args, classified.path);
    if (why) return deny(EXIT_DENIED, "segment_denied", why);
  }

  // Hard credit ceiling per play: spend-class commands stop once metered spend reaches the cap.
  if (classified.cls === "spend" && o.play) {
    meterWorkflow(o, args, classified.path);
    if (classified.path.join(" ") === "approvals approve") meterOwnWorkflow(o);
    const p = loadPlay(o.factory, o.play);
    const cap = o.factory.config.maxCreditsPerPlay;
    if (p.spend.actualCredits >= cap) {
      return deny(EXIT_BUDGET, "budget_exhausted", `play ${refString(o.play)} has spent ${p.spend.actualCredits} of its ${cap} credit budget; ask a human to raise maxCreditsPerPlay`);
    }
  }

  // Help requests run only `<path> --help`: a "--help" placed as an option value must never smuggle the real command through.
  const runArgs = classified.reason === "help" || classified.reason === "help/version" ? [...classified.path, "--help"] : args;
  return { classified, expected, runArgs };
}

/** Commands whose success creates something Greenware owns, and what kind of thing. */
function createdKind(path: string[]): ResourceKind | null {
  const key = path.join(" ");
  if (key === "audiences create") return "audience";
  if (key === "audiences fields create") return "field";
  if (key === "workflows create") return "workflow";
  return null;
}

/** Record what Clay just created in the client's resource registry. */
function recordResource(o: ClayCallOptions, args: string[], classified: Classified, json: unknown): void {
  const kind = createdKind(classified.path);
  const a = json as { id?: unknown; name?: unknown; entityType?: unknown; dataType?: unknown } | undefined;
  if (!kind || typeof a?.id !== "string") return;
  const flags = argParts(args, classified.path.length).flags;
  addResource(o.factory, o.client, {
    kind,
    id: a.id,
    name: typeof a.name === "string" ? a.name : (flags.get("--name") ?? ""),
    entityType: typeof a.entityType === "string" ? a.entityType : flags.get("--entity-type"),
    dataType: typeof a.dataType === "string" ? a.dataType : flags.get("--data-type"),
    createdAt: nowIso(),
    stage: o.stage,
    play: o.play ? refString(o.play) : null,
  });
}

/** Every check that runs on the CLI's answer, then the ledger. */
function complete(args: string[], o: ClayCallOptions, classified: Classified, expected: string | null, raw: { exitCode: number; stdout: string; stderr: string }): ClayCallResult {
  const json = parseJson(raw.stdout);
  let result: ClayCallResult = { ...raw, json, classified };
  // Belt and braces: every response that names its workspace must name ours.
  const respWs = workspaceIdOf(json);
  if (expected && respWs && respWs !== expected) {
    const msg = `response came from workspace ${respWs}, expected ${expected}`;
    result = { exitCode: EXIT_WORKSPACE, stdout: "", stderr: errorEnvelope("workspace_mismatch", msg), classified, denied: msg };
  }
  meterRun(o, classified.path, json);
  if (result.exitCode === 0) recordResource(o, args, classified, json);
  const fake = raw.exitCode === 0 ? falseSuccess(classified.path, json) : null;
  if (fake) result = { ...result, exitCode: 2, stderr: errorEnvelope("validation_error", fake) };
  record(o, args, result);
  return result;
}

/** The only path from Greenware to the Clay CLI. */
export function clayx(args: string[], o: ClayCallOptions): ClayCallResult {
  const p = prepare(args, o);
  if ("denied" in p) {
    record(o, args, p.denied);
    return p.denied;
  }
  return complete(args, o, p.classified, p.expected, exec(p.runArgs, o));
}

function execAsync(args: string[], o: ClayCallOptions): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (o.mode === "twin") return Promise.resolve(exec(args, o));
  const bin = process.env.GW_CLAY_BIN ?? "clay";
  return new Promise((done) => {
    const child = spawn(bin, args, { env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(o.factory, o.client) } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ exitCode: 5, stdout: "", stderr: errorEnvelope("spawn_failed", `${bin}: ${e.message}`) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Many read-only calls at once (bulk reads such as `functions get` for every function). Each call passes
 * the same guards as clayx; anything that isn't a read is refused. Results come back in input order.
 */
export async function clayxReads(argsList: string[][], o: ClayCallOptions, concurrency = 4): Promise<ClayCallResult[]> {
  const results: ClayCallResult[] = new Array(argsList.length);
  let next = 0;
  const worker = async () => {
    while (next < argsList.length) {
      const i = next++;
      const args = argsList[i]!;
      const p = prepare(args, o);
      if ("denied" in p) {
        record(o, args, p.denied);
        results[i] = p.denied;
      } else if (p.classified.cls !== "read") {
        const msg = `clayxReads runs read-only commands; \`clay ${p.classified.path.join(" ")}\` is ${p.classified.cls}`;
        results[i] = { exitCode: EXIT_DENIED, stdout: "", stderr: errorEnvelope("not_a_read", msg), classified: p.classified, denied: msg };
        record(o, args, results[i]!);
      } else {
        results[i] = complete(args, o, p.classified, p.expected, await execAsync(p.runArgs, o));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, argsList.length)) }, worker));
  return results;
}
