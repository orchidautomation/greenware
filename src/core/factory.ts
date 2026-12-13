import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument } from "yaml";
import { z } from "zod";
import { FactoryError, readYaml, UsageError, writeAtomic, writeYaml, zodIssues } from "./fsutil.ts";
import { ClientConfig, DEFAULT_EFFORT, DEFAULT_MODELS, FactoryConfig } from "./schemas.ts";

/** Root of the installed greenware package (prompts, blueprints, knowledge, fixtures live here). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Flags for every Bun that runs Greenware's own code: Bun otherwise reads bunfig.toml (whose `preload` runs code
 * first) and .env files from its working directory, which may be a play folder a stage agent wrote (ORCHID-332).
 */
export const BUN_RUN_FLAGS = [`--config=${join(PACKAGE_ROOT, "src", "runtime.bunfig.toml")}`, "--no-env-file"] as const;

export { FactoryError };

export interface Factory {
  root: string;
  config: FactoryConfig;
}

/** Per-user Greenware state (the remembered factory, the Clay CLI install). GREENWARE_STATE_DIR overrides. */
export function stateDir(): string {
  return process.env.GREENWARE_STATE_DIR ?? join(process.env.HOME ?? "~", ".greenware");
}

/** Remember `root` as the user's factory, so gw works from any folder. */
export function rememberFactory(root: string): void {
  mkdirSync(stateDir(), { recursive: true });
  writeAtomic(join(stateDir(), "factory"), `${resolve(root)}\n`);
}

/** The factory `gw init` or `gw start` last set up, if it still exists. */
export function rememberedFactory(): string | null {
  const p = join(stateDir(), "factory");
  if (!existsSync(p)) return null;
  const root = readFileSync(p, "utf8").trim();
  return root && existsSync(join(root, "factory.yaml")) ? root : null;
}

/**
 * The factory to use: GW_HOME if set; else the nearest directory above `start` with factory.yaml;
 * else the remembered factory (so `gw status` works from anywhere once one exists).
 */
export function findFactoryRoot(start = process.cwd()): string | null {
  if (process.env.GW_HOME) {
    const home = resolve(process.env.GW_HOME);
    return existsSync(join(home, "factory.yaml")) ? home : null;
  }
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "factory.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return rememberedFactory();
    dir = parent;
  }
}

export function loadFactory(start?: string): Factory {
  const root = findFactoryRoot(start);
  if (!root) throw new FactoryError("No factory yet. Run `gw start` to set one up (or `gw init <folder>`).");
  let config: FactoryConfig;
  try {
    config = FactoryConfig.parse(parseYaml(readFileSync(join(root, "factory.yaml"), "utf8")));
  } catch (e) {
    const issues = e instanceof z.ZodError ? zodIssues(e) : (e as Error).message.split("\n")[0];
    throw new FactoryError(`factory.yaml in ${root} is invalid: ${issues}. Fix it by hand, or restore it from git.`);
  }
  // Environment overrides make tests and twin demos easy without editing files. A value that isn't one of
  // the choices is refused: a mistyped GW_CLAY must not leave a rehearsal running against the live workspace.
  const runner = process.env.GW_RUNNER;
  if (runner !== undefined && runner !== "") {
    if (!RUNNER_MODES.includes(runner as FactoryConfig["runner"])) throw new UsageError(`GW_RUNNER must be one of ${RUNNER_MODES.join(", ")}; got "${runner}"`);
    config.runner = runner as FactoryConfig["runner"];
  }
  const clay = process.env.GW_CLAY;
  if (clay !== undefined && clay !== "") {
    if (!CLAY_MODES.includes(clay as FactoryConfig["clay"])) throw new UsageError(`GW_CLAY must be one of ${CLAY_MODES.join(", ")}; got "${clay}"`);
    config.clay = clay as FactoryConfig["clay"];
  }
  return { root, config };
}

export const RUNNER_MODES: readonly FactoryConfig["runner"][] = ["headless", "herdr", "scripted"];
export const CLAY_MODES: readonly FactoryConfig["clay"][] = ["live", "twin"];

/** What factory.yaml says on disk, before GW_RUNNER and GW_CLAY apply. */
export function diskRunner(root: string): FactoryConfig["runner"] {
  return FactoryConfig.parse(parseYaml(readFileSync(join(root, "factory.yaml"), "utf8"))).runner;
}

/** Change the `runner` key of the factory.yaml on disk, and nothing else (comments and other keys stay as they are). */
export function setDiskRunner(root: string, runner: FactoryConfig["runner"]): void {
  const path = join(root, "factory.yaml");
  const doc = parseDocument(readFileSync(path, "utf8"));
  doc.set("runner", runner);
  writeAtomic(path, String(doc));
}

/**
 * What a factory repo must never commit. Commit client context, standards, decisions and play artifacts
 * (they're the audit trail); keep logins, holdouts (often personal data), spend ledgers, the engine's
 * signing secret and per-stage context copies out.
 */
export const FACTORY_GITIGNORE = `# Greenware factory: what to commit and what stays out, https://docs.greenware.sh/guides/factory-in-git
# Clay logins (one per client)
clients/*/.clay/
# Holdout data: often personal data, and only Verify may see it
clients/*/gold/
# Suppression lists (customer domains, do-not-contact emails): client data
clients/*/suppression/
# Spend ledgers and run records (large, operational)
clients/*/ledger.jsonl
# The engine's signing secret, cache and gw shim
.greenware/
# Per-stage context snapshots (copies of client files and knowledge)
plays/*/*/.greenware/
# Onboarding and shortlist work folders (raw web pages and Clay facts)
onboarding/
# Hand-written setup scripts, if any
prereqs/
.env
.env.*
`;

export function initFactory(root: string, opts: { runner?: FactoryConfig["runner"]; clay?: FactoryConfig["clay"] } = {}): Factory {
  const path = join(root, "factory.yaml");
  if (existsSync(path)) throw new FactoryError(`factory.yaml already exists in ${root}`);
  // Tier models and effort written out, so a new factory.yaml shows what there is to change.
  const config = FactoryConfig.parse({ schema: "greenware.factory/v1", models: DEFAULT_MODELS, agents: { effort: DEFAULT_EFFORT }, ...opts });
  mkdirSync(join(root, "clients"), { recursive: true });
  mkdirSync(join(root, "plays"), { recursive: true });
  writeYaml(path, config);
  writeAtomic(join(root, ".gitignore"), FACTORY_GITIGNORE);
  return { root, config };
}

export function clientDir(f: Factory, id: string): string {
  return join(f.root, "clients", id);
}

export function loadClient(f: Factory, id: string): ClientConfig {
  // An id `gw client add` would refuse can't name a client, so don't send anyone there; checking first also
  // keeps an id like ../acme from reading a client.yaml outside clients/.
  if (!ClientConfig.shape.id.safeParse(id).success) {
    throw new FactoryError(
      `Unknown client "${id}": that isn't a valid client id. Client ids are lowercase letters, digits and dashes, starting with a letter or digit, e.g. "acme". \`gw client list\` shows your clients.`,
    );
  }
  const path = join(clientDir(f, id), "client.yaml");
  if (!existsSync(path)) throw new FactoryError(`Unknown client "${id}". Run \`gw client add ${id}\`.`);
  const client = readYaml(path, ClientConfig, "Fix it by hand, or restore it from git.");
  // A folder that arrived any other way than `gw client add` (a copy, a restore, a template) can carry the
  // original's id, and every Clay call, login, standard, holdout and ledger write follows the id, not the folder.
  if (client.id !== id) {
    throw new FactoryError(
      `clients/${id}/client.yaml says id: ${client.id}, but its folder is clients/${id}. Set id: ${id} in that file: the Clay workspace, login, standards, holdouts and ledger follow the id, so this folder would act as ${client.id}.`,
    );
  }
  return client;
}

/**
 * The id a client folder's client.yaml names when it differs from the folder, for `gw doctor` to report a
 * mismatch `loadClient` refuses. Null when they agree or the file can't be read (that has its own failure).
 */
export function clientIdMismatch(f: Factory, folder: string): string | null {
  try {
    const config = parseYaml(readFileSync(join(clientDir(f, folder), "client.yaml"), "utf8")) as { id?: unknown };
    return typeof config?.id === "string" && config.id !== folder ? config.id : null;
  } catch {
    return null;
  }
}

export function listClients(f: Factory): string[] {
  const dir = join(f.root, "clients");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => existsSync(join(dir, d, "client.yaml"))).sort();
}

export function clayConfigHome(f: Factory, client: ClientConfig): string {
  const p = client.clayConfigHome.replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
  return isAbsolute(p) ? p : join(clientDir(f, client.id), p);
}

/** The blank client context written by `gw client add`. Onboarding replaces it only while it is untouched. */
export const CLIENT_CLAUDE_MD = (name: string) => `# ${name}: client context

Agents read this file before every stage. Keep it short and factual. Mark unknowns as unknown.

## Company
- What they sell:
- Who buys it:

## ICP
- Firmographics (industry, headcount, geography, revenue):
- Disqualifiers:

## Personas
- Buyer titles and seniority:

## Systems
- CRM:
- Sequencer:
- Key CRM fields and owners:

## Suppression
- Existing customers, open opportunities, partners, competitors:

## Existing work in this workspace
- Workflows agents must not touch, and conventions to follow:

## Budget
- Monthly Clay credit allowance for factory plays:

## Sources
- Where each fact came from:
`;

export function addClient(
  f: Factory,
  input: { id: string; name?: string; domain?: string; clayWorkspaceId?: string | null; clayConfigHome?: string },
): ClientConfig {
  const dir = clientDir(f, input.id);
  if (existsSync(join(dir, "client.yaml"))) throw new FactoryError(`Client "${input.id}" already exists.`);
  const client = ClientConfig.parse({
    schema: "greenware.client/v1",
    id: input.id,
    name: input.name ?? input.id,
    ...(input.domain ? { domain: normalizeDomain(input.domain) } : {}),
    clayWorkspaceId: input.clayWorkspaceId ?? null,
    ...(input.clayConfigHome ? { clayConfigHome: input.clayConfigHome } : {}),
  });
  mkdirSync(join(dir, "gold"), { recursive: true });
  writeYaml(join(dir, "client.yaml"), client);
  writeAtomic(join(dir, "CLAUDE.md"), CLIENT_CLAUDE_MD(client.name));
  writeAtomic(
    join(dir, "gold", "README.md"),
    "# Gold sets (holdouts)\n\nLabeled records the Verify stage scores against. The Build stage cannot read this folder.\n\n- `closed_won.csv`: domain, close_date\n- `known_bad.csv`: domain, reason\n- `good_contacts.csv`: domain, title, linkedin_url\n",
  );
  return client;
}

/** "https://www.Acme.com/pricing" -> "acme.com". */
export function normalizeDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/^www\./, "");
}

export function saveClient(f: Factory, client: ClientConfig): ClientConfig {
  const next = ClientConfig.parse(client);
  writeYaml(join(clientDir(f, next.id), "client.yaml"), next);
  return next;
}

/** A tiny `gw` shim on PATH so stage agents can call `gw clay …` wherever greenware is installed. */
export function ensureShim(f: Factory): string {
  const bin = join(f.root, ".greenware", "bin");
  const shim = join(bin, "gw");
  // Agents call gw through this shim: it must run the same copy of Greenware as the engine running them,
  // so it follows whichever copy runs the factory now (after an update or a move), not the first one.
  // gw clay runs from the play folder, which stage agents write: Bun must not read a bunfig.toml (preload scripts)
  // or .env file from there (ORCHID-332), so the shim pins Greenware's own config and skips .env files.
  const body = `#!/bin/sh\nexec bun ${BUN_RUN_FLAGS.map((a) => `"${a}"`).join(" ")} "${join(PACKAGE_ROOT, "src", "cli", "main.ts")}" "$@"\n`;
  if (!existsSync(shim) || readFileSync(shim, "utf8") !== body) {
    mkdirSync(bin, { recursive: true });
    writeFileSync(shim, body);
    chmodSync(shim, 0o755);
  }
  return bin;
}

/**
 * Build a PATH with `<factory>/.greenware/bin` strictly first (ahead of `~/.local/bin` or any other `gw`),
 * deduplicating any prior occurrence of the shim dir.
 */
export function shimPath(f: Factory, basePath = process.env.PATH ?? ""): string {
  const bin = ensureShim(f);
  const rest = basePath.split(":").filter((p) => p && p !== bin);
  return [bin, ...rest].join(":");
}

/**
 * POSIX shell command that puts `<factory>/.greenware/bin` back ahead of `~/.local/bin` inside an
 * interactive login shell after `~/.zshrc` or `~/.bashrc` has run.
 */
export function shimExportCommand(f: Factory): string {
  const bin = ensureShim(f);
  return `export PATH='${bin.replaceAll("'", "'\\''")}':"$PATH"`;
}

