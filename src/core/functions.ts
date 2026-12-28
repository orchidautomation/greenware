import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, clayxReads } from "../clay/clayx.ts";
import { KNOWLEDGE_DIR, renderTemplate } from "../runner/prompt.ts";
import { SCRIPTED_DIR } from "../runner/scripted.ts";
import type { StageContext } from "../runner/types.ts";
import { agentSettings } from "./agents.ts";
import { clientDir, type Factory, FactoryError, loadClient, PACKAGE_ROOT } from "./factory.ts";
import { nowIso, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { hideClay, hideClayText, hidePeople } from "./private-data.ts";
import { assertClientAgentFolder, assertClientAgentIsolated, type ClientAgent, clientAgentArgs, clientAgentSettingsPath, runClientAgent } from "./onboard.ts";
import { bareId, type ContractCheck, compareContract, driftSummary, functionRef, isWorkflowFunction, REFRESH_FIX, schemaFields } from "./function-contracts.ts";
import type { ClientConfig } from "./schemas.ts";

/**
 * The client's function shortlist (`gw client functions`): which of the workspace's Clay functions plays
 * should reuse, for what, and which to avoid. Workspaces accumulate near-duplicates (a shared `bg_`
 * version, a `_production_candidate`, a `_poc`, an old copy); without a shortlist every plan rebuilds
 * account resolution, employment checks and enrollment from raw actions.
 *
 * The engine collects the catalog (deterministic, read-only); one agent with file tools only writes the
 * prescriptions; the engine validates that every catalog function is placed and no id is invented.
 */

export const FUNCTIONS_PROMPT = join(PACKAGE_ROOT, "prompts", "client", "functions.md");
export const SHORTLIST_HEADINGS = ["## Use these", "## Candidates", "## Don't use", "## Gaps", "## Sources"];
/** Most functions to read per refresh (`functions list` pages 20 at a time). */
export const MAX_FUNCTIONS = 200;
/** Parallel `functions get` calls. The CLI is CPU-bound at startup, so more than the core count gains little. */
export const FUNCTION_READ_CONCURRENCY = 4;

export interface FunctionEntry {
  id: string;
  name: string;
  kind: string;
  source: string;
  description: string | null;
  createdAt: string | null;
  /** Input names; a trailing * marks required. */
  inputs: string[];
  outputs: string[];
  /** Set when `functions get` failed; the entry is still listed. */
  error?: string;
  /**
   * Workflow functions only: the published contract compared with what the workflow returns (ORCHID-293).
   * `drift` means plays can't map some returned fields, or map one that never comes; `unknown` says why it
   * couldn't be compared. Absent for table functions and unreadable entries.
   */
  contract?: ContractCheck;
}

export interface FunctionCatalog {
  collectedAt: string;
  workspaceId: string | null;
  functions: FunctionEntry[];
}

export { bareId, functionRef, isWorkflowFunction } from "./function-contracts.ts";

/** The hash of functions.md when the waiting shortlist proposal was written; null when none waits or it predates this record. */
export function functionsProposalBase(f: Factory, clientId: string): string | null {
  try {
    const stamp = JSON.parse(readFileSync(join(clientDir(f, clientId), "research", "functions-last-run.json"), "utf8")) as { proposalBaseHash?: string | null };
    return stamp.proposalBaseHash ?? null;
  } catch {
    return null;
  }
}

export function catalogPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "functions.json");
}

export function loadCatalog(path: string): FunctionCatalog | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FunctionCatalog;
  } catch {
    return null;
  }
}

function clay(f: Factory, client: ClientConfig, args: string[]) {
  return clayx(args, { factory: f, client, stage: "human", mode: f.config.clay });
}

/**
 * Read every function in the workspace: `functions list` (all pages), then `functions get` for inputs and
 * outputs. Full detail (including the function's own step layout) goes to `detailDir` for the agent.
 */
export async function collectFunctions(f: Factory, client: ClientConfig, detailDir?: string): Promise<FunctionCatalog> {
  const listed: Array<{ id: string; name: string; kind?: string; source?: string; description?: string | null; createdAt?: string }> = [];
  let cursor: string | undefined;
  do {
    const r = clay(f, client, ["functions", "list", ...(cursor ? ["--cursor", cursor] : [])]);
    if (r.exitCode !== 0) throw new FactoryError(`clay functions list failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 200)}`);
    const page = r.json as { data?: typeof listed; cursor?: string } | undefined;
    listed.push(...(page?.data ?? []));
    cursor = page?.data?.length ? page.cursor : undefined;
  } while (cursor && listed.length < MAX_FUNCTIONS);

  if (detailDir) mkdirSync(detailDir, { recursive: true });
  const unique = [...new Map(listed.slice(0, MAX_FUNCTIONS).map((fn) => [bareId(fn.id), fn])).entries()];
  // One `functions get` per function, a few at a time: each is its own CLI process (~1.5 s of startup).
  const details = await clayxReads(
    unique.map(([id, fn]) => ["functions", "get", functionRef({ id, kind: fn.kind })]),
    { factory: f, client, stage: "human", mode: f.config.clay },
    FUNCTION_READ_CONCURRENCY,
  );
  const functions: FunctionEntry[] = unique.map(([id, fn], i) => {
    const entry: FunctionEntry = {
      id,
      name: fn.name,
      kind: fn.kind ?? "unknown",
      source: fn.source ?? "unknown",
      description: fn.description || null,
      createdAt: fn.createdAt ?? null,
      inputs: [],
      outputs: [],
    };
    const d = details[i]!;
    const detail = d.json as { inputSchema?: unknown; outputSchema?: unknown; schema?: string; description?: string; source?: string } | undefined;
    if (d.exitCode === 0 && detail) {
      if (entry.source === "unknown" && detail.source) entry.source = detail.source;
      entry.inputs = schemaFields(detail.inputSchema, true);
      entry.outputs = schemaFields(detail.outputSchema, false);
      if (!entry.description && detail.description) entry.description = detail.description;
      if (detailDir) {
        // The step layout is long XML; keep enough to see which providers and checks a function runs.
        // Hidden before it is cut: half a key has no shape to find.
        writeJson(join(detailDir, `${id}.json`), hideClay({ ...entry, schema: typeof detail.schema === "string" ? hideClayText(detail.schema).slice(0, 40_000) : null }));
      }
    } else {
      entry.error = `functions get failed (exit ${d.exitCode})`;
    }
    // git takes functions.json.
    return hideClay({ ...entry, description: entry.description && hidePeople(entry.description) });
  });
  await compareWorkflowContracts(f, client, functions);
  return { collectedAt: nowIso(), workspaceId: client.clayWorkspaceId, functions };
}

/**
 * Compare each readable workflow function's contract with its workflow (read-only, a few calls at a time): the
 * workflow's graph, its newest completed run, then that run's outputs. Plans read the result in functions.json.
 */
async function compareWorkflowContracts(f: Factory, client: ClientConfig, functions: FunctionEntry[]): Promise<void> {
  const wfs = functions.filter((x) => isWorkflowFunction(x) && !x.error);
  if (!wfs.length) return;
  const o = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const why = (r: { exitCode: number; stderr: string }) => `exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n").at(-1)!.slice(0, 160)}` : ""}`;
  const graphs = await clayxReads(wfs.map((x) => ["workflows", "graph", "get", x.id, "--mode", "full"]), o, FUNCTION_READ_CONCURRENCY);
  const lists = await clayxReads(wfs.map((x) => ["workflows", "runs", "list", x.id, "--status", "completed", "--limit", "1"]), o, FUNCTION_READ_CONCURRENCY);
  const latest = lists.map((r) => (r.exitCode === 0 ? (r.json as { data?: Array<{ runId?: string }> } | undefined)?.data?.[0]?.runId : undefined));
  const withRun = latest.flatMap((id, i) => (id ? [{ i, id }] : []));
  const runs = await clayxReads(withRun.map((x) => ["workflows", "runs", "get", x.id, "--verbose"]), o, FUNCTION_READ_CONCURRENCY);
  wfs.forEach((fn, i) => {
    const g = graphs[i]!;
    if (g.exitCode !== 0) {
      fn.contract = { status: "unknown", reason: `its workflow couldn't be read (${why(g)})` };
      return;
    }
    const k = withRun.findIndex((x) => x.i === i);
    const run = lists[i]!.exitCode !== 0 ? `runs list ${why(lists[i]!)}` : k < 0 ? null : runs[k]!.exitCode === 0 ? { id: withRun[k]!.id, detail: runs[k]!.json } : `runs get ${why(runs[k]!)}`;
    fn.contract = compareContract(fn.outputs, g.json, run);
  });
}

/** One line per workflow function whose contract drifted from its workflow, or couldn't be compared with it. */
export function contractLines(catalog: FunctionCatalog): string[] {
  return catalog.functions.flatMap((x) => {
    const c = x.contract;
    if (c?.status === "drift") return [`! ${x.name} (${x.id}): contract drift: ${driftSummary(c)}; ${REFRESH_FIX}.`];
    if (c?.status === "unknown") return [`couldn't compare ${x.name} (${x.id}) with its workflow: ${c.reason}.`];
    return [];
  });
}

/** Body of each "### " entry under each "## " section of a shortlist. */
function entries(text: string): Array<{ section: string; title: string; body: string }> {
  const out: Array<{ section: string; title: string; body: string }> = [];
  let section = "";
  let cur: { section: string; title: string; body: string } | null = null;
  for (const line of text.split("\n")) {
    if (/^## /.test(line)) {
      section = line.trim();
      cur = null;
    } else if (/^### /.test(line)) {
      cur = { section, title: line.slice(4).trim(), body: "" };
      out.push(cur);
    } else if (cur) cur.body += `${line}\n`;
  }
  return out;
}

/** Function ids an entry claims (`- Id: \`t_…\`` or `- Ids: \`t_…\`, \`t_…\``). */
function entryIds(body: string): string[] {
  const line = body.split("\n").find((l) => /^\s*- Ids?:/.test(l));
  return line ? [...line.matchAll(/`([^`]+)`/g)].map((m) => bareId(m[1]!)) : [];
}

/** Deterministic checks on a shortlist against the catalog it was written from. */
export function validateShortlist(text: string, catalog: FunctionCatalog): string[] {
  const errors: string[] = [];
  for (const h of SHORTLIST_HEADINGS) {
    if (!new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m").test(text)) errors.push(`functions.md is missing the heading "${h}"`);
  }
  const known = new Set(catalog.functions.map((x) => x.id));
  const placed = new Set<string>();
  for (const e of entries(text)) {
    if (e.section === "## Gaps" || e.section === "## Sources") continue;
    const ids = entryIds(e.body);
    if (!ids.length) {
      errors.push(`functions.md: "${e.title}" has no "- Id:" line with a backticked function id`);
      continue;
    }
    for (const id of ids) {
      if (!known.has(id)) errors.push(`functions.md: "${e.title}" names ${id}, which is not in the workspace's function catalog`);
      placed.add(id);
    }
    const need = e.section === "## Don't use" ? ["- Why not:"] : ["- Does:", "- Use when:", "- Covers:"];
    for (const n of need) if (!e.body.includes(n)) errors.push(`functions.md: "${e.title}" (${e.section.slice(3)}) needs a "${n}" line`);
  }
  const missing = catalog.functions.filter((x) => !placed.has(x.id));
  if (missing.length) {
    errors.push(
      `functions.md leaves out ${missing.length} catalog function(s); place each under Use these, Candidates or Don't use (group look-alikes with "- Ids:"): ${missing
        .slice(0, 12)
        .map((x) => `${x.id} (${x.name})`)
        .join(", ")}${missing.length > 12 ? ", …" : ""}`,
    );
  }
  return errors;
}

export interface ShortlistOptions {
  model?: string;
  /** Re-run the agent even when the catalog hasn't changed since the installed shortlist. */
  force?: boolean;
  runner?: "headless" | "scripted";
  onEvent?: StageContext["onEvent"];
  log?: (line: string) => void;
}

export interface ShortlistResult {
  workDir: string;
  installed: "functions.md" | "functions.proposed.md" | "unchanged";
  path: string;
  functions: number;
  costUsd?: number;
}

const AGENT_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

/** The shortlist agent: files only, no shell, no web, no MCP. It reads Clay facts the engine collected. */
function shortlistAgent(f: Factory, model: string): ClientAgent {
  return {
    model,
    effort: agentSettings(f, "shortlist").effort.value,
    tools: AGENT_TOOLS,
    allow: AGENT_TOOLS,
    settingsFile: clientAgentSettingsPath(f, "shortlist"),
  };
}

export function shortlistArgs(f: Factory, model: string): string[] {
  return clientAgentArgs(f, shortlistAgent(f, model));
}

/** Latest onboarding run's workflow diagrams, which show which functions live workflows call. */
function latestDiagrams(f: Factory, clientId: string): string | null {
  const base = join(f.root, "onboarding", clientId);
  if (!existsSync(base)) return null;
  const runs = readdirSync(base)
    .filter((d) => existsSync(join(base, d, "facts", "diagrams")))
    .sort();
  return runs.length ? join(base, runs.at(-1)!, "facts", "diagrams") : null;
}

export async function shortlistFunctions(f: Factory, clientId: string, opts: ShortlistOptions = {}): Promise<ShortlistResult> {
  const log = opts.log ?? (() => {});
  const client = loadClient(f, clientId);
  const cdir = clientDir(f, clientId);
  const workDir = join(f.root, "onboarding", clientId, `functions-${nowIso().replace(/[:.]/g, "-")}`);
  const contextDir = join(workDir, "context");
  const runner = opts.runner ?? (f.config.runner === "scripted" ? "scripted" : "headless");
  // Before anything is written there: the folder may be a link, even one to nowhere.
  if (runner !== "scripted") assertClientAgentFolder(f, clientId);
  mkdirSync(contextDir, { recursive: true });

  log(`Reading ${clientId}'s Clay functions (read-only)…`);
  const catalog = await collectFunctions(f, client, join(workDir, "facts", "functions"));
  writeJson(join(workDir, "facts", "functions.json"), catalog);
  log(`  ${catalog.functions.length} functions (${catalog.functions.filter((x) => x.error).length} unreadable)`);
  for (const l of contractLines(catalog)) log(`  ${l}`);

  // Nothing changed since the installed shortlist (same functions, same contracts): keep it, skip the agent.
  const catalogSha = sha256([JSON.stringify(catalog.functions)]);
  const stampPath = join(cdir, "research", "functions-last-run.json");
  const stamp = existsSync(stampPath) ? (JSON.parse(readFileSync(stampPath, "utf8")) as { sha?: string; catalogSha?: string; proposalBaseHash?: string | null }) : {};
  const current = join(cdir, "functions.md");
  const untouched = existsSync(current) && sha256([readFileSync(current, "utf8")]) === stamp.sha;
  if (!opts.force && untouched && stamp.catalogSha === catalogSha) {
    writeJson(catalogPath(f, clientId), catalog);
    log("  The catalog is unchanged since the installed shortlist; kept it (use --force to rewrite).");
    return { workDir, installed: "unchanged", path: current, functions: catalog.functions.length };
  }

  // Claude Code's settings and version matter only now: an unchanged shortlist starts no agent.
  if (runner !== "scripted") assertClientAgentIsolated(f, clientId);
  cpSync(join(KNOWLEDGE_DIR), join(contextDir, "knowledge"), { recursive: true });
  const claudeMd = join(cdir, "CLAUDE.md");
  if (existsSync(claudeMd)) cpSync(claudeMd, join(contextDir, "CLAUDE.md"));
  if (existsSync(current)) cpSync(current, join(contextDir, "current-functions.md"));
  const diagrams = latestDiagrams(f, clientId);
  if (diagrams) cpSync(diagrams, join(contextDir, "diagrams"), { recursive: true });

  const basePrompt = renderTemplate(readFileSync(FUNCTIONS_PROMPT, "utf8"), {
    client: clientId,
    clientName: client.name,
    today: nowIso().slice(0, 10),
    workDir,
    catalog: join(workDir, "facts", "functions.json"),
    detailDir: join(workDir, "facts", "functions"),
    contextDir,
    diagrams: diagrams ? join(contextDir, "diagrams") : "(none: run `gw client research` to collect workflow diagrams)",
    current: existsSync(current) ? join(contextDir, "current-functions.md") : "(none yet)",
    count: String(catalog.functions.length),
  });

  const model = opts.model ?? agentSettings(f, "shortlist").model.value;
  let errors: string[] = [];
  let costUsd = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = errors.length ? `${basePrompt}\n\n## Fix these validation errors from your previous attempt\n${errors.map((e) => `- ${e}`).join("\n")}\n` : basePrompt;
    log(attempt === 1 ? `Writing the shortlist (${runner === "scripted" ? "scripted" : `claude ${model}`}, files only)…` : "Fixing validation errors…");
    if (runner === "scripted") {
      const src = join(SCRIPTED_DIR, process.env.GW_FUNCTIONS_SCENARIO ?? "functions");
      if (!existsSync(src)) throw new FactoryError(`no scripted functions fixture at ${src}`);
      cpSync(join(src, "functions.md"), join(workDir, "functions.md"));
    } else {
      const r = await runClientAgent(f, shortlistAgent(f, model), { cwd: workDir, prompt, onEvent: opts.onEvent });
      costUsd += r.costUsd ?? 0;
      if (!r.ok) throw new FactoryError(`The shortlist agent failed: ${r.error ?? "unknown error"} (work folder: ${workDir})`);
    }
    const out = join(workDir, "functions.md");
    errors = existsSync(out) ? validateShortlist(readFileSync(out, "utf8"), catalog) : ["functions.md is missing"];
    if (!errors.length) break;
  }
  if (errors.length) {
    throw new FactoryError(`The shortlist is invalid after a retry; nothing was installed (work folder: ${workDir}):\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  }

  // The catalog is engine-owned and always refreshed; the shortlist never overwrites a human's edits.
  writeJson(catalogPath(f, clientId), catalog);
  const edited = existsSync(current) && !untouched;
  const installed = edited ? "functions.proposed.md" : "functions.md";
  const text = readFileSync(join(workDir, "functions.md"), "utf8");
  writeAtomic(join(cdir, installed), text);
  mkdirSync(join(cdir, "research"), { recursive: true });
  if (edited) {
    // Keep the last machine-installed sha for the "unchanged" check, and record the file this proposal
    // was built from so accept can refuse if it changed since.
    writeJson(stampPath, {
      ...stamp,
      at: nowIso(),
      proposalBaseHash: existsSync(current) ? sha256([readFileSync(current, "utf8")]) : null,
      workDir,
      functions: catalog.functions.length,
      costUsd: costUsd || null,
    });
  } else {
    writeJson(stampPath, { at: nowIso(), sha: sha256([text]), catalogSha, workDir, functions: catalog.functions.length, costUsd: costUsd || null, proposalBaseHash: null });
  }
  return { workDir, installed, path: join(cdir, installed), functions: catalog.functions.length, costUsd: costUsd || undefined };
}
