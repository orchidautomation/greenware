import { otherClientsPinning, sharedWorkspaceMessage } from "./workspace-owner.ts";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { clayx, clayxReads } from "../clay/clayx.ts";
import {
  claudeVersionBelowMinimum,
  claudeVersionLine,
  denyPathRule,
  inheritedAdditionalDirectories,
  managedSettingsWidening,
  MIN_CLAUDE_CODE_VERSION,
  RESTRICTED_SETTINGS,
  runClaude,
  STAGE_FILESYSTEM_SETTINGS,
  unmatchableFolderText,
  unmatchableRuleFolders,
  writeAgentSettings,
} from "../runner/headless.ts";
import { AGENT_CONFIG_FILES, BUN_PLANT_GLOBS, FACTORY_FILE_GLOBS } from "../runner/stage-policy.ts";
import { KNOWLEDGE_DIR, renderTemplate } from "../runner/prompt.ts";
import { SCRIPTED_DIR } from "../runner/scripted.ts";
import type { StageContext, StageRunResult } from "../runner/types.ts";
import {
  CLIENT_CLAUDE_MD,
  clientDir,
  type Factory,
  FactoryError,
  loadClient,
  normalizeDomain,
  PACKAGE_ROOT,
  saveClient,
} from "./factory.ts";
import { agentSettings } from "./agents.ts";
import { snapshotBlueprints } from "./blueprints.ts";
import { keepReading, READING_OUTPUT, readingBrief, readingErrors, wordsToRead } from "./icp-onboard.ts";
import { collectAudienceProfiles } from "./onboard-profiles.ts";
import { FIELD_ENTITIES, proposeFieldMap } from "./fields.ts";
import { nowIso, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { hideClay, hideClayText } from "./private-data.ts";
import type { ClientConfig } from "./schemas.ts";
import { ProposedStandards, withClientLock } from "./standards.ts";
import { ONBOARD_HEADINGS, validateOnboarding } from "./validate.ts";

/**
 * Client onboarding (`gw client research`): a domain plus the client's Clay login in, a filled-in client
 * context (CLAUDE.md) and an independent research brief out.
 *
 * The engine collects Clay facts itself (read-only, deterministic); one research agent with web access but
 * no shell and no Clay access reads them, researches the company and writes both files; the engine
 * validates them and installs them without overwriting a human's edits.
 */

export const ONBOARD_PROMPT = join(PACKAGE_ROOT, "prompts", "client", "research.md");
const READING_PROMPT = join(PACKAGE_ROOT, "prompts", "client", "icp-reading.md");

/** Connection types onboarding asks Clay about. `app-accounts list` needs one type per call; unknown types return none. */
export const INTEGRATION_TYPES = [
  "salesforce",
  "hubspot",
  "pipedrive",
  "attio",
  "outreach",
  "salesloft",
  "apollo",
  "instantly",
  "smartlead",
  "lemlist",
  "heyreach",
  "amplemarket",
  "gong",
  "marketo",
  "pardot",
  "customerio",
  "intercom",
  "zendesk",
  "slack",
  "snowflake-key-pair",
  "bigquery",
  "zoominfo",
  "linkedin-ads",
  "google-ads",
  "meta-ads",
];

/** How many of the most recent named workflows get a diagram in the facts. */
export const MAX_DIAGRAMS = 12;

export interface FactSource {
  source: string;
  ok: boolean;
  detail: string;
}

export interface OnboardOptions {
  domain?: string;
  model?: string;
  /** Override the factory's runner (tests). Onboarding runs headless unless the factory is scripted. */
  runner?: "headless" | "scripted";
  onEvent?: StageContext["onEvent"];
  log?: (line: string) => void;
}

/** Why onboarding wrote CLAUDE.md or a proposal instead: a blank template, an earlier proposal/research, or a person's edit. */
export type ContextReason = "template" | "proposal" | "edited";

export interface OnboardResult {
  /** Field mappings written to fields.proposed.yaml for a person to review, as "concept → field" lines. */
  proposedFields: string[];
  /** The client's own customer profile was read, and research's rewording of it waits among the proposed standards. */
  profileRead: boolean;
  workDir: string;
  installed: "CLAUDE.md" | "CLAUDE.proposed.md";
  /** `template`: installed CLAUDE.md; `proposal`: the last research's own context (or a waiting proposal) is newer; `edited`: a person wrote CLAUDE.md. */
  contextReason: ContextReason;
  briefPath: string;
  facts: FactSource[];
  workspacePinned: string | null;
  costUsd?: number;
}

interface LastRun {
  installed?: string;
  /** Hash of the last machine-written CLAUDE.md, so a later run can tell it from a person's edit. */
  contextHash?: string | null;
  /** Hash of CLAUDE.md when the waiting proposal was written, so accept can refuse if it changed since. */
  proposalBaseHash?: string | null;
}

function readLastRun(path: string): LastRun {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LastRun;
  } catch {
    return {};
  }
}

function clay(f: Factory, client: ClientConfig, args: string[]) {
  // Stage "human" in clayx can only read and save [GREENWARE] segments; onboarding itself only reads.
  return clayx(args, { factory: f, client, stage: "human", mode: f.config.clay });
}

function errMsg(stderr: string): string {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error: { message: string } }).error.message;
  } catch {
    return stderr.trim().slice(0, 200) || "failed";
  }
}

export interface SignedInWorkspace {
  id: string;
  name: string | null;
  active: boolean;
}

/**
 * What the client's own Clay login answers to (`clay whoami`): the workspace commands run against, and
 * every workspace signed in to that login (Clay lists them only when there is more than one).
 */
export function loginWorkspaces(f: Factory, clientId: string): { active: SignedInWorkspace; all: SignedInWorkspace[] } {
  // Asked without the pin: the question is what this login answers to, which may not be the pinned workspace.
  const r = clay(f, { ...loadClient(f, clientId), clayWorkspaceId: null }, ["whoami"]);
  const json = r.json as { workspace?: { id?: string | number; name?: string | null }; signedInWorkspaces?: Array<{ id?: unknown; name?: unknown; active?: unknown }> } | undefined;
  const ws = json?.workspace;
  if (r.exitCode !== 0 || ws?.id === undefined) {
    throw new FactoryError(`Clay is not signed in for ${clientId} (${errMsg(r.stderr)}). Sign in first: gw client login ${clientId}`);
  }
  const active: SignedInWorkspace = { id: String(ws.id), name: typeof ws.name === "string" ? ws.name : null, active: true };
  const listed = (json?.signedInWorkspaces ?? [])
    .filter((w) => w.id !== undefined)
    .map((w) => ({ id: String(w.id), name: typeof w.name === "string" ? w.name : null, active: String(w.id) === active.id }));
  return { active, all: listed.some((w) => w.active) ? listed : [active, ...listed] };
}

/**
 * One client = one Clay login = one workspace. Pin the workspace the login resolves to when the client has
 * none; refuse when it is pinned to a different one (the login belongs to someone else's workspace). The
 * workspace's name is kept in client.yaml so status and the ownership check can show it. `only`: the workspace a
 * person chose, so one signed in to since is never pinned instead.
 */
export function pinWorkspace(f: Factory, clientId: string, opts: { confirmed?: boolean; only?: string } = {}): { client: ClientConfig; workspace: { id: string; name?: string } } {
  const client = loadClient(f, clientId);
  const { active, all } = loginWorkspaces(f, clientId);
  const id = active.id;
  const name = active.name ?? undefined;
  if (opts.only && opts.only !== id) throw new FactoryError(signedInElsewhere(clientId));
  if (client.clayWorkspaceId && client.clayWorkspaceId !== id) {
    throw new FactoryError(`${clientId} is pinned to workspace ${client.clayWorkspaceId}, but its Clay login resolves to ${id}${name ? ` (${name})` : ""}. Sign in to the right workspace, or fix clayWorkspaceId in client.yaml.`);
  }
  // One workspace = one client (ORCHID-243): a login copied from another client resolves to that client's workspace.
  const others = otherClientsPinning(f, id, clientId);
  if (others.length) throw new FactoryError(sharedWorkspaceMessage(clientId, id, others));
  const doubt = workspaceMismatch(client, active.name);
  if (doubt && !client.clayWorkspaceConfirmed && !opts.confirmed) throw new FactoryError(workspaceRefusal(client, active, doubt, all.length > 1));
  const confirm = doubt !== null && !client.clayWorkspaceConfirmed;
  const changed = !client.clayWorkspaceId || (name !== undefined && client.clayWorkspaceName !== name) || confirm;
  const pinned = changed
    ? saveClient(f, { ...client, clayWorkspaceId: id, ...(name !== undefined ? { clayWorkspaceName: name } : {}), ...(confirm ? { clayWorkspaceConfirmed: true } : {}) })
    : client;
  return { client: pinned, workspace: { id, name } };
}

export const signedInElsewhere = (clientId: string): string =>
  `${clientId} signed in to another Clay workspace while this question was open, so nothing was pinned. Run gw client login ${clientId} again.`;

/**
 * Why a play can't use this workspace yet, and the one command that fixes it. Only a person at a terminal
 * can confirm it: the command is `gw client login`, which asks, and never takes `--yes` for an agent.
 */
export function workspaceRefusal(client: ClientConfig, workspace: { id: string; name: string | null }, doubt: string, several: boolean): string {
  const label = `${workspace.id}${workspace.name ? ` (${workspace.name})` : ""}`;
  return `Not pinned: ${label} may not be ${client.name}'s workspace (${doubt}). Every play for ${client.id} would read and build there. Only a person can confirm it: ask the user to run this in their own terminal and answer its prompt (don't pass --yes):\n  gw client login ${client.id}${several ? ` --workspace ${workspace.id}` : ""}`;
}

/** Words that say nothing about whose workspace it is. */
const GENERIC_WORDS = new Set(["inc", "llc", "ltd", "corp", "co", "com", "io", "ai", "the", "and", "workspace", "team", "company", "group", "hq", "gtm", "clay"]);

function words(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
}

/** "P&G", "Go To", "IBM": no piece of it is long enough to know a company by. */
const isShort = (name: string) => !words(name).some((w) => w.length > 3);

/** A whole name to compare: letters and digits, without what companies and Clay add to one, or the twin's own mark. */
const wholeName = (s: string) =>
  s
    .toLowerCase()
    .replace(/ \(twin\)$/, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => !/^(inc|llc|ltd|corp|co|clay|workspace|team)$/.test(w))
    .join("");

/**
 * Why a Clay workspace may not belong to the client, or null when its name looks like the client's. Signing
 * in with a personal account pins the operator's own workspace otherwise, and every play then targets it.
 * The twin is checked like live: it names its workspace after the client, or after GW_TWIN_WORKSPACE_NAME.
 *
 * A name of short pieces ("P&G", "AB") passes only as the whole workspace name: "AB Growth" can be another company, and
 * asking a person once costs less than building in the wrong client's workspace.
 */
export function workspaceMismatch(client: ClientConfig, workspaceName: string | null | undefined): string | null {
  if (!workspaceName) return "Clay didn't say what this workspace is called";
  if (/\bpersonal\b/i.test(workspaceName)) return `"${workspaceName}" looks like a personal workspace`;
  const flat = workspaceName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const names = [client.name, client.id, ...(client.domain ? [client.domain.split(".")[0]!] : [])];
  // An id or a domain is short because the client's name is. Initech's id "us" is an abbreviation, not what it is called.
  const [short, long] = [isShort(client.name) ? names.filter(isShort) : [], names.filter((n) => !isShort(n))];
  if (long.flatMap(words).some((w) => flat.includes(w))) return null;
  const whole = wholeName(workspaceName);
  if (whole && short.some((n) => wholeName(n) === whole)) return null;
  if (!long.length) return `${client.name} is too short a name to know its workspace by unless the names are the same, and this one is "${workspaceName}"`;
  return `"${workspaceName}" shares no name with ${client.name}${client.domain ? ` (${client.domain})` : ""}`;
}

/** Why the client's pinned workspace may not be its own and nobody has confirmed it (null: fine, confirmed, or not yet named). Readiness and createPlay share it. */
export function workspaceDoubt(client: ClientConfig): string | null {
  if (!client.clayWorkspaceId || client.clayWorkspaceName === undefined || client.clayWorkspaceConfirmed) return null;
  return workspaceMismatch(client, client.clayWorkspaceName);
}

interface WorkflowSummary {
  id: string;
  name: string;
  description: string | null;
  publishedSnapshotId: string | null;
  createdAt?: string;
}

/** Read-only Clay facts for the research agent, written to <workDir>/facts/. Each source may fail on its own. */
export async function collectClayFacts(f: Factory, client: ClientConfig, factsDir: string): Promise<FactSource[]> {
  mkdirSync(join(factsDir, "diagrams"), { recursive: true });
  const facts: FactSource[] = [];
  const record = (source: string, ok: boolean, detail: string) => facts.push({ source, ok, detail });

  const bc = clay(f, client, ["knowledge-hub", "business-context", "get"]);
  const sections = (bc.json as { sections?: unknown[] } | undefined)?.sections;
  if (bc.exitCode === 0 && sections) {
    writeJson(join(factsDir, "business-context.json"), hideClay(bc.json));
    record("clay knowledge-hub business-context get", true, `${sections.length} sections`);
  } else record("clay knowledge-hub business-context get", false, errMsg(bc.stderr));

  const connections: Record<string, Array<{ id: string; name?: string; type?: string; tenantName?: string; createdAt?: string }>> = {};
  const failedTypes: string[] = [];
  const typeReads = await clayxReads(
    INTEGRATION_TYPES.map((type) => ["app-accounts", "list", "--filter", `type=${type}`]),
    { factory: f, client, stage: "human", mode: f.config.clay },
  );
  for (const [i, type] of INTEGRATION_TYPES.entries()) {
    const r = typeReads[i]!;
    const data = (r.json as { data?: Array<Record<string, unknown>> } | undefined)?.data;
    if (r.exitCode !== 0 || !data) {
      failedTypes.push(type);
      continue;
    }
    // Keep what identifies a connection; drop who authenticated it (a person's email).
    const mine = data.filter((a) => a.type === undefined || a.type === type || a.app === type);
    if (mine.length) {
      connections[type] = mine.map((a) => ({
        id: String(a.id),
        name: typeof a.name === "string" ? a.name.replace(/\S+@\S+/g, "<user>") : undefined,
        type: (a.type ?? a.app) as string | undefined,
        tenantName: a.tenantName as string | undefined,
        createdAt: a.createdAt as string | undefined,
      }));
    }
  }
  writeJson(join(factsDir, "connections.json"), { checkedTypes: INTEGRATION_TYPES, failedTypes, connections });
  record(
    "clay app-accounts list --filter type=<each>",
    failedTypes.length < INTEGRATION_TYPES.length,
    `${INTEGRATION_TYPES.length} types checked; connected: ${Object.entries(connections).map(([t, a]) => `${t} ×${a.length}`).join(", ") || "none"}${failedTypes.length ? `; failed: ${failedTypes.join(", ")}` : ""}`,
  );

  const wl = clay(f, client, ["workflows", "list"]);
  const workflows = ((wl.json as { data?: WorkflowSummary[] } | undefined)?.data ?? []).map((w) => ({
    id: w.id,
    name: w.name,
    description: w.description ?? null,
    published: Boolean(w.publishedSnapshotId),
    createdAt: w.createdAt ?? null,
  }));
  if (wl.exitCode === 0) {
    writeJson(join(factsDir, "workflows.json"), hideClay(workflows));
    record("clay workflows list", true, `${workflows.length} workflows (${workflows.filter((w) => w.published).length} published)`);
  } else record("clay workflows list", false, errMsg(wl.stderr));

  const named = workflows
    .filter((w) => !/^(untitled|new) workflow$/i.test(w.name.trim()))
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
    .slice(0, MAX_DIAGRAMS);
  let diagrams = 0;
  const diagramReads = await clayxReads(
    named.map((w) => ["workflows", "diagram", w.id]),
    { factory: f, client, stage: "human", mode: f.config.clay },
  );
  for (const [i, w] of named.entries()) {
    const d = diagramReads[i]!;
    const text = (d.json as { diagram?: string } | undefined)?.diagram;
    if (d.exitCode === 0 && text) {
      writeAtomic(join(factsDir, "diagrams", `${w.id}.mmd`), hideClayText(`%% ${w.name}\n${text}\n`));
      diagrams++;
    }
  }
  if (named.length) record("clay workflows diagram <id>", diagrams > 0, `${diagrams} of the ${named.length} most recent named workflows`);

  // Audiences: what segments already exist, and how big each record store is (both free reads).
  // Clay pages audiences 50 at a time; walk every page and omit a type whose walk cannot finish rather than truncate it.
  const audiences: Record<string, Array<{ id: string; name: string; description: string | null }>> = {};
  const counts: Record<string, number | null> = {};
  for (const type of ["companies", "people"]) {
    const rows: Array<{ id: string; name: string; description: string | null }> = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let complete = false;
    for (let page = 0; page < 100; page++) {
      const r = clay(f, client, ["audiences", "list", "--entity-type", type, ...(cursor ? ["--cursor", cursor] : [])]);
      const body = r.json as { data?: Array<{ id: string; name: string; description?: string | null }>; cursor?: unknown } | undefined;
      if (r.exitCode !== 0 || !Array.isArray(body?.data)) break;
      rows.push(...body.data.map((a) => ({ id: a.id, name: a.name, description: a.description ?? null })));
      const next = typeof body.cursor === "string" && body.cursor ? body.cursor : undefined;
      if (!next) {
        complete = true;
        break;
      }
      if (seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    if (complete) audiences[type] = rows;
  }
  for (const type of ["companies", "people", "deals"]) {
    const r = clay(f, client, ["audiences", "records", "search-count", "--entity-type", type]);
    const n = (r.json as { count?: unknown } | undefined)?.count;
    counts[type] = r.exitCode === 0 && typeof n === "number" ? n : null;
  }
  const listed = Object.values(audiences).reduce((n, a) => n + a.length, 0);
  if (Object.keys(audiences).length || Object.values(counts).some((n) => n !== null)) {
    writeJson(join(factsDir, "audiences.json"), hideClay({ recordCounts: counts, audiences }));
    record(
      "clay audiences list / records search-count",
      true,
      `${listed} saved audiences; records: ${Object.entries(counts).map(([t, n]) => `${t} ${n ?? "unknown"}`).join(", ")}`,
    );
  } else record("clay audiences list / records search-count", false, "Audiences not readable in this workspace");

  // The client's own fields, for the field map onboarding proposes (ORCHID-286).
  const fields: Record<string, Array<{ id: string; name: string; dataType: string }>> = {};
  for (const type of FIELD_ENTITIES) {
    const r = clay(f, client, ["audiences", "fields", "list", "--entity-type", type, "--include-system"]);
    const data = (r.json as { data?: Array<{ id: string; name: string; dataType?: string }> } | undefined)?.data;
    if (r.exitCode === 0 && data) fields[type] = data.map((x) => ({ id: x.id, name: x.name, dataType: x.dataType ?? "unknown" }));
  }
  if (Object.keys(fields).length) {
    writeJson(join(factsDir, "audience-fields.json"), hideClay({ fields }));
    record("clay audiences fields list", true, Object.entries(fields).map(([t, x]) => `${t} ${x.length}`).join(", "));
  } else record("clay audiences fields list", false, "Audiences fields not readable in this workspace");

  const budgets = clay(f, client, ["budgets", "list"]);
  if (budgets.exitCode === 0) {
    const n = (budgets.json as { data?: unknown[] } | undefined)?.data?.length ?? 0;
    writeJson(join(factsDir, "budgets.json"), budgets.json);
    record("clay budgets list", true, `${n} budgets assignable`);
  } else record("clay budgets list", false, errMsg(budgets.stderr));

  writeAtomic(
    join(factsDir, "facts.md"),
    `# Clay facts (collected by the engine, read-only, ${nowIso()})\n\n${facts.map((x) => `- ${x.ok ? "✓" : "✗"} \`${x.source}\`: ${x.detail}`).join("\n")}\n`,
  );
  return facts;
}

/** True while the client's CLAUDE.md is still exactly what `gw client add` wrote. */
export function isTemplateContext(f: Factory, client: ClientConfig): boolean {
  const p = join(clientDir(f, client.id), "CLAUDE.md");
  if (!existsSync(p)) return true;
  const text = readFileSync(p, "utf8");
  return text.trim() === "" || text === CLIENT_CLAUDE_MD(client.name);
}

/** Remember the new machine-written CLAUDE.md after a person accepts a proposal, so the next run can tell it from a hand edit. */
export function recordContextBaseline(f: Factory, clientId: string): void {
  const dir = clientDir(f, clientId);
  const path = join(dir, "research", "last-run.json");
  writeJson(path, { ...readLastRun(path), contextHash: sha256([readFileSync(join(dir, "CLAUDE.md"), "utf8")]), proposalBaseHash: null });
}

/** The hash of CLAUDE.md when the waiting proposal was written; null when no proposal is waiting or it predates this record. */
export function contextProposalBase(f: Factory, clientId: string): string | null {
  return readLastRun(join(clientDir(f, clientId), "research", "last-run.json")).proposalBaseHash ?? null;
}

/** Tools for the research agent: files plus the web, no shell (so no Clay, no filesystem escapes). */
export const RESEARCH_ALLOWED_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"];

/** Where Claude Code keeps user-scope MCP servers (`claude mcp add -s user`). */
export function claudeUserConfigPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
}

/**
 * A client agent starts with --strict-mcp-config, so only the servers in --mcp-config exist: the allowed
 * user-scope servers are handed over there. claude.ai connectors, plugin servers and servers not on the allow
 * list are not loaded.
 */
export function allowedMcpConfig(allow: string[], configPath = claudeUserConfigPath()): string | null {
  if (!existsSync(configPath)) return null;
  let servers: Record<string, unknown> = {};
  try {
    servers = (JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
  } catch {
    return null;
  }
  const wanted = Object.fromEntries(Object.entries(servers).filter(([name]) => allow.includes(`mcp__${name}`)));
  return Object.keys(wanted).length ? JSON.stringify({ mcpServers: wanted }) : null;
}

/**
 * `--mcp-config` for the allowed user-scope servers, written where the agent can't read it (their env holds
 * API keys; .greenware/ is outside the work folder and denied). Returns the path and a cleanup.
 */
export function writeResearchMcpConfig(f: Factory, userConfigPath?: string): { path: string; cleanup: () => void } | null {
  const json = allowedMcpConfig(f.config.agents.mcpAllow, userConfigPath);
  if (!json) return null;
  const dir = join(f.root, ".greenware", "tmp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `mcp-${process.pid}-${Date.now()}.json`);
  writeFileSync(path, json, { mode: 0o600 });
  return { path, cleanup: () => rmSync(path, { force: true }) };
}

/** Where one client agent's `--settings` file goes: the factory's private folder, which the agent can't read. */
export function clientAgentSettingsPath(f: Factory, agent: "research" | "shortlist"): string {
  return join(f.root, ".greenware", "tmp", `${agent}-${process.pid}-${Date.now()}.settings.json`);
}

export interface ClientAgent {
  model: string;
  effort: string;
  /** The built-in tools `--restricted` strips that this agent re-enables. */
  tools: readonly string[];
  /** What it may use without asking: its tools, plus any allowed MCP servers. */
  allow: readonly string[];
  settingsFile: string;
  mcpConfigFile?: string;
  /** The AGENT_CONFIG_FILES this agent is there to write; the rest are denied. */
  writes?: ReadonlyArray<(typeof AGENT_CONFIG_FILES)[number]>;
}

/**
 * A client agent's rules: no shell, and never the factory's client folders, private folder, config or plays. Its work
 * folder is under onboarding/, and there it may not write what a stage may not write in its play: the files that change
 * what Bun runs, a factory.yaml, and an agent's config and memory files (ORCHID-720).
 */
function clientAgentRules(f: Factory, agent: ClientAgent): { allow: string[]; deny: string[] } {
  const guarded = [`${f.root}/clients/**`, `${f.root}/.greenware/**`, `${f.root}/factory.yaml`, `${f.root}/plays/**`];
  const steering = [...BUN_PLANT_GLOBS, ...FACTORY_FILE_GLOBS, ...AGENT_CONFIG_FILES.filter((p) => !agent.writes?.includes(p))].filter((p) => !p.startsWith("**/"));
  return {
    allow: [...agent.allow],
    deny: ["Bash", ...guarded.flatMap((p) => [denyPathRule("Read", p), denyPathRule("Edit", p)]), ...steering.map((p) => denyPathRule("Edit", `${f.root}/onboarding/**/${p}`))],
  };
}

/**
 * How the agents that work on a client outside a play (research, function shortlist) are launched: the same
 * isolation a stage agent gets (ORCHID-447). `--restricted` loads no user, project or local settings, the
 * `--settings` file carries only the sign-in settings, hooks off and the folder boundary, and only the MCP servers
 * handed to `--mcp-config` exist.
 */
export function clientAgentArgs(f: Factory, agent: ClientAgent): string[] {
  const rules = clientAgentRules(f, agent);
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    agent.model,
    "--effort",
    agent.effort,
    "--permission-mode",
    "dontAsk",
    ...RESTRICTED_SETTINGS,
    "--tools",
    agent.tools.join(","),
    "--settings",
    agent.settingsFile,
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--allowedTools",
    rules.allow.join(","),
    "--disallowedTools",
    rules.deny.join(","),
    ...(agent.mcpConfigFile ? ["--mcp-config", agent.mcpConfigFile] : []),
  ];
}

/**
 * Why a client agent's work folder isn't in the factory's own onboarding/, or null when it is. Its file rules and gw's
 * check for planted files (playConfigFile) both go by that folder's real path, so a link that leads out of it, or an
 * `Onboarding` on a disk that ignores case, would leave the agent's folder unguarded.
 */
function workFolderProblem(f: Factory, clientId: string): string | null {
  const own = join(realpathSync.native(f.root), "onboarding");
  for (const [path, inside] of [[join(f.root, "onboarding"), (p: string) => p === own], [join(f.root, "onboarding", clientId), (p: string) => p.startsWith(`${own}/`)]] as const) {
    if (!lstatSync(path, { throwIfNoEntry: false })) continue; // gw makes it, in its place
    let real: string | null = null;
    try {
      real = realpathSync.native(path);
    } catch {
      /* a link to nowhere */
    }
    if (real === null || !inside(real))
      return `its work folder ${path} ${real === null ? "is a link that leads nowhere" : `is really ${real}`}, and the rules that guard an agent's files hold only in ${own}. Put an ordinary folder named ${basename(path)} there instead (or move what is there away: gw makes a new one)`;
  }
  return null;
}

/** Refuses a client agent whose folder its file rules wouldn't guard. gw checks this before it writes in that folder. */
export function assertClientAgentFolder(f: Factory, clientId: string): void {
  const folder = unmatchableRuleFolders(f.root)[0];
  if (folder) {
    const { why, fix } = unmatchableFolderText(folder);
    throw new FactoryError(`The agent did not run: ${why}, so it could change files only gw may write. ${fix}, then run the command again.`);
  }
  const work = workFolderProblem(f, clientId);
  if (work) throw new FactoryError(`The agent did not run: ${work}, then run the command again.`);
}

/** Refuses to start a client agent where its folder, or Claude Code's settings or version, would widen it, as a stage is refused. */
export function assertClientAgentIsolated(f: Factory, clientId: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  assertClientAgentFolder(f, clientId);
  const where = (found: Array<{ file: string; entries: string[] }>) => found.map((w) => `${w.file} (${w.entries.join(", ")})`).join("; ");
  const dirs = inheritedAdditionalDirectories(env, platform);
  if (dirs.length) {
    throw new FactoryError(`The agent did not run: Claude Code's settings give it working directories outside its own folder (${where(dirs)}). Remove permissions.additionalDirectories from ${dirs.length === 1 ? "that file" : "those files"}, then run the command again.`);
  }
  const managed = managedSettingsWidening(env, platform);
  if (managed.length) {
    throw new FactoryError(`The agent did not run: Claude Code's managed settings would let it use tools outside its rules (${where(managed)}). Ask whoever manages Claude Code on this machine to remove those permissions.allow rules or that defaultMode, then run the command again.`);
  }
  const old = claudeVersionBelowMinimum(claudeVersionLine(env.GW_CLAUDE_BIN ?? "claude"));
  if (old) {
    throw new FactoryError(`The agent did not run: Claude Code ${old} is older than ${MIN_CLAUDE_CODE_VERSION}, and older versions ignore the settings that keep an agent inside its folder. Update Claude Code (run \`claude update\`), then run the command again.`);
  }
}

/** Write one client agent's settings, run it, and remove the files that may hold keys, however it ends. */
export async function runClientAgent(
  f: Factory,
  agent: ClientAgent,
  run: { cwd: string; prompt: string; onEvent?: StageContext["onEvent"] },
): Promise<StageRunResult> {
  const files = [agent.settingsFile, ...(agent.mcpConfigFile ? [agent.mcpConfigFile] : [])];
  try {
    mkdirSync(join(f.root, ".greenware", "tmp"), { recursive: true, mode: 0o700 });
    writeAgentSettings(agent.settingsFile, { permissions: { ...STAGE_FILESYSTEM_SETTINGS, ...clientAgentRules(f, agent) } });
    return await runClaude({ args: clientAgentArgs(f, agent), env: {}, transientFiles: files, ...run });
  } finally {
    rmSync(agent.settingsFile, { force: true });
  }
}

/** The research agent: files and the web, plus the MCP servers the factory allows. */
function researchAgent(f: Factory, model: string, mcpConfigFile?: string, settingsFile = clientAgentSettingsPath(f, "research")): ClientAgent {
  return {
    model,
    effort: agentSettings(f, "onboarding").effort.value,
    tools: RESEARCH_ALLOWED_TOOLS,
    // dontAsk runs only these: the agent reads untrusted pages, so tools that send or write stay out of reach.
    allow: [...RESEARCH_ALLOWED_TOOLS, ...f.config.agents.mcpAllow],
    settingsFile,
    mcpConfigFile,
    writes: ["CLAUDE.md"], // the client context, its main output
  };
}

export function researchArgs(f: Factory, model: string, mcpConfigFile?: string): string[] {
  return clientAgentArgs(f, researchAgent(f, model, mcpConfigFile));
}

async function runWithMcp<T>(f: Factory, run: (mcpConfigFile?: string) => Promise<T>): Promise<T> {
  const mcp = writeResearchMcpConfig(f);
  try {
    return await run(mcp?.path);
  } finally {
    mcp?.cleanup();
  }
}

/** What research writes beside its reading of the customer profile. */
const RESEARCH_OUTPUTS = ["CLAUDE.md", "brief.md", "standards.json", "fields.json"];

function headingsBlock(): string {
  return Object.entries(ONBOARD_HEADINGS)
    .map(([file, hs]) => `- ${file}: ${hs.join(" · ")}`)
    .join("\n");
}

function runScripted(workDir: string): StageRunResult {
  const scenario = process.env.GW_ONBOARD_SCENARIO ?? "onboard";
  const src = join(SCRIPTED_DIR, scenario);
  if (!existsSync(src)) return { ok: false, error: `no scripted onboarding fixture ${scenario}` };
  for (const name of readdirSync(src)) cpSync(join(src, name), join(workDir, name), { recursive: true });
  return { ok: true, sessionId: `scripted-${scenario}` };
}

export async function onboardClient(f: Factory, clientId: string, opts: OnboardOptions = {}): Promise<OnboardResult> {
  const log = opts.log ?? (() => {});
  let client = loadClient(f, clientId);
  const domain = opts.domain ? normalizeDomain(opts.domain) : client.domain;
  if (!domain) throw new FactoryError(`${clientId} has no domain. Run \`gw client research ${clientId} --domain <company.com>\`.`);
  if (domain !== client.domain) client = saveClient(f, { ...client, domain });

  const runner = opts.runner ?? (f.config.runner === "scripted" ? "scripted" : "headless");
  // Before any Clay read or web research: a machine that can't isolate the agent gets nothing started.
  if (runner !== "scripted") assertClientAgentIsolated(f, clientId);
  log(`Checking the Clay login for ${clientId}…`);
  const pinnedBefore = client.clayWorkspaceId;
  const { client: pinned, workspace } = pinWorkspace(f, clientId);
  client = pinned;
  const workspacePinned = pinnedBefore ? null : workspace.id;
  log(`  workspace ${workspace.id}${workspace.name ? ` (${workspace.name})` : ""}${workspacePinned ? ", pinned to the client" : ""}`);

  const stamp = nowIso().replace(/[:.]/g, "-");
  const workDir = join(f.root, "onboarding", clientId, stamp);
  const factsDir = join(workDir, "facts");
  const contextDir = join(workDir, "context");
  log("Reading the workspace (read-only): business context, connections, workflows, budgets…");
  const facts = await collectClayFacts(f, client, factsDir);
  for (const x of facts) log(`  ${x.ok ? "✓" : "✗"} ${x.source}: ${x.detail}`);

  // Hermetic context, like a play stage: the agent reads only its own folder.
  mkdirSync(contextDir, { recursive: true });
  cpSync(KNOWLEDGE_DIR, join(contextDir, "knowledge"), { recursive: true });
  const blueprints = snapshotBlueprints(f.root, join(contextDir, "blueprints"));
  const template = isTemplateContext(f, client);
  const prior = readLastRun(join(clientDir(f, clientId), "research", "last-run.json"));
  const priorContext = join(clientDir(f, clientId), "CLAUDE.md");
  const contextHash = existsSync(priorContext) ? sha256([readFileSync(priorContext, "utf8")]) : null;
  // A blank template, the last research's own context (no proposal, or one already waiting), or a person's edit.
  const contextReason: ContextReason = template ? "template" : prior.contextHash && prior.contextHash === contextHash ? "proposal" : "edited";
  if (!template) cpSync(priorContext, join(contextDir, "current-CLAUDE.md"));

  // The customer profile in the client's own words, for the agent to read clause by clause (ORCHID-745).
  const profile = await readingBrief(f, client, factsDir, contextReason === "edited");
  facts.push(...profile.facts);
  for (const x of profile.facts) log(`  ${x.ok ? "✓" : "✗"} ${x.source}: ${x.detail}`);
  const icpReading = profile.skip ? `Skip this file: ${profile.skip}.` : renderTemplate(readFileSync(READING_PROMPT, "utf8"), { words: wordsToRead(profile, factsDir, workDir), factsDir });

  const basePrompt = renderTemplate(readFileSync(ONBOARD_PROMPT, "utf8"), {
    client: clientId,
    clientName: client.name,
    domain,
    today: nowIso().slice(0, 10),
    workDir,
    factsDir,
    knowledgeDir: join(contextDir, "knowledge"),
    blueprintsDir: join(contextDir, "blueprints"),
    blueprints: blueprints.map((b) => b.id).join(", ") || "(none)",
    currentContext: template
      ? "None: the client's CLAUDE.md is still the blank template."
      : `\`${join(contextDir, "current-CLAUDE.md")}\`: written or edited by a human. Every fact in it stands unless you have stronger, cited evidence; keep its **(confirm)** marks unless you resolved them.`,
    headings: headingsBlock(),
    icpReading,
  });

  const model = opts.model ?? agentSettings(f, "onboarding").model.value;
  let errors: string[] = [];
  let costUsd = 0;
  const runAgent = async (prompt: string) => {
    const r =
      runner === "scripted"
        ? runScripted(workDir)
        : await runWithMcp(f, (file) => runClientAgent(f, researchAgent(f, model, file), { cwd: workDir, prompt, onEvent: opts.onEvent }));
    costUsd += r.costUsd ?? 0;
    return r;
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = errors.length
      ? `${basePrompt}\n\n## Fix these validation errors from your previous attempt\n${errors.map((e) => `- ${e}`).join("\n")}\n`
      : basePrompt;
    log(attempt === 1 ? `Researching ${domain} (${runner === "scripted" ? "scripted" : `claude ${model}`}, web + workspace facts)…` : "Fixing validation errors…");
    const r = await runAgent(prompt);
    if (!r.ok) throw new FactoryError(`The research agent failed: ${r.error ?? "unknown error"} (work folder: ${workDir})`);
    errors = validateOnboarding(workDir);
    if (!errors.length) break;
  }
  if (errors.length) {
    throw new FactoryError(`Research output is invalid after a retry; nothing was installed (work folder: ${workDir}):\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  }

  // One more try at the profile's reading alone. It never costs the research: whatever else that run touched is put back.
  const mend = readingErrors(workDir, profile);
  if (mend.length) {
    log(`Asking the agent to mend its reading of the customer profile (${mend.length} ${mend.length === 1 ? "problem" : "problems"})…`);
    const written = RESEARCH_OUTPUTS.flatMap((name) => (existsSync(join(workDir, name)) ? [{ name, body: readFileSync(join(workDir, name)) }] : []));
    const r = await runAgent(`# Greenware · client onboarding · ${client.name}: mend ${READING_OUTPUT}\n\nYou researched this client and wrote \`${join(workDir, READING_OUTPUT)}\`. gw checked it and found problems. Write that one file again and change nothing else; no web research is needed.\n\n${icpReading}\n\n## The problems\n${mend.map((e) => `- ${e}`).join("\n")}\n\nIf a clause is right as it is, leave it: a person is then asked about it.\n`);
    if (!r.ok) log(`  the agent couldn't mend it: ${r.error ?? "unknown error"}`);
    for (const name of RESEARCH_OUTPUTS) rmSync(join(workDir, name), { force: true });
    for (const x of written) writeFileSync(join(workDir, x.name), x.body);
  }

  const cdir = clientDir(f, clientId);
  const installed = template ? "CLAUDE.md" : "CLAUDE.proposed.md";
  cpSync(join(workDir, "CLAUDE.md"), join(cdir, installed));
  // Keep the baseline of the last machine-written CLAUDE.md; a proposal does not replace it, so a later hand
  // edit is still visible. A template install is the new baseline.
  const contextBaseline = template ? sha256([readFileSync(join(cdir, "CLAUDE.md"), "utf8")]) : prior.contextHash ?? null;
  // Proposed standards (optional output): a person adopts them with `gw client standards <id> --accept`.
  const proposed = join(workDir, "standards.json");
  if (existsSync(proposed)) {
    let parsed: ReturnType<typeof ProposedStandards.parse> | null = null;
    try {
      parsed = ProposedStandards.parse(JSON.parse(readFileSync(proposed, "utf8")));
    } catch (e) {
      log(`  (standards.json from the research agent was not valid and was skipped: ${(e as Error).message.slice(0, 160)})`);
    }
    // Never while a person's approval is being saved: it saves the proposal it showed.
    if (parsed?.standards.length) withClientLock(f, clientId, () => writeJson(join(cdir, "standards.proposed.json"), parsed));
  }
  const reading = keepReading(f, clientId, workDir, profile);
  log(`  ${reading.says}`);
  // Proposed field map (optional output): a person adopts it with `gw client research <id> --accept-proposal`.
  const proposedFields = proposeFieldMap(f, client.id, join(workDir, "fields.json"), join(factsDir, "audience-fields.json"), log);
  const briefPath = join(cdir, "research", "brief.md");
  mkdirSync(join(cdir, "research"), { recursive: true });
  cpSync(join(workDir, "brief.md"), briefPath);
  const profiles = await collectAudienceProfiles(f, client, join(cdir, "research"));
  facts.push(...profiles);
  for (const x of profiles) log("  " + (x.ok ? "✓ " : "✗ ") + x.source + ": " + x.detail);
  writeJson(join(cdir, "research", "last-run.json"), {
    at: nowIso(),
    domain,
    workDir,
    installed,
    contextHash: contextBaseline,
    proposalBaseHash: installed === "CLAUDE.proposed.md" ? contextHash : null,
    facts,
    costUsd: costUsd || null,
  });
  return { workDir, installed, contextReason, briefPath, facts, workspacePinned, proposedFields, profileRead: reading.ofClient && existsSync(join(cdir, "standards.proposed.json")), costUsd: costUsd || undefined };
}
