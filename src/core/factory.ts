import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument } from "yaml";
import { z } from "zod";
import { isThere } from "./disk.ts";
import { FactoryError, readYaml, UsageError, writeAtomic, writeYaml, zodIssues } from "./fsutil.ts";
import { ClientConfig, DEFAULT_EFFORT, DEFAULT_MODELS, FactoryConfig } from "./schemas.ts";

/** Root of the installed greenware package (prompts, blueprints, knowledge, fixtures live here). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Flags for every Bun that runs Greenware's own code: Bun otherwise reads bunfig.toml (whose `preload` runs code
 * first) and .env files from its working directory, which may be a play folder a stage agent wrote (ORCHID-332).
 */
export const BUN_RUN_FLAGS = [`--config=${join(PACKAGE_ROOT, "src", "runtime.bunfig.toml")}`, "--no-env-file"] as const;

/**
 * Files Bun reads from its working directory and every folder above it, and that no Bun flag turns off quietly: their
 * `paths` choose which file an import, or the script Bun was given, resolves to (ORCHID-720). Bun finds them in any
 * letter case.
 */
export const BUN_PATH_CONFIGS = ["tsconfig.json", "jsconfig.json"] as const;

/** What marks the folder holding a state.json as a play, and not another tool's state file. */
const PLAY_STATE_MARK = "greenware.play/";

/** The refusal's error code, in the envelope `gw clay` prints. */
export const PLAY_CONFIG_CODE = "play_folder_config";
export const PLAY_CONFIG_HINT = "nothing in a play or onboarding folder needs this file. A stage that cannot delete it stops and records its path as a blocker; a person deletes it";
const PLAY_CONFIG_WHY = "Not run: a play or onboarding folder may not hold a tsconfig.json or jsconfig.json, because Bun reads it whenever gw or clay runs there. Delete";
const PLAY_CONFIG_NEXT = "then run the command again";

/** `next` is what follows deleting the file, when it isn't the same command again. */
export function playConfigMessage(file: string, next = PLAY_CONFIG_NEXT): string {
  return `${PLAY_CONFIG_WHY} ${file.replace(/[\u0000-\u001f\u007f]/g, "?")}, ${next}.`;
}

/**
 * The tsconfig.json or jsconfig.json that Bun, started in `from`, would read from a folder agents write in: a play's, or
 * the factory's onboarding/ (client research and the function shortlist work there). Null when there is none. It looks
 * from `from` up to that folder, on real paths, as Bun does. One above it (a factory kept inside a TypeScript project)
 * is the person's own and doesn't count. PLAY_GUARD_SH is the same rule in sh.
 */
export function playConfigFile(from: string): string | null {
  let dir: string;
  try {
    dir = realpathSync(from);
  } catch {
    return null; // no such folder: nothing starts there
  }
  let found: string | null = null;
  for (;;) {
    found ??= pathConfigIn(dir);
    if (found && (isPlayFolder(dir) || isOnboardingFolder(dir))) return found;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function pathConfigIn(dir: string): string | null {
  // By name first: on a disk that folds case, that also finds every spelling the disk takes for the same file.
  for (const name of BUN_PATH_CONFIGS) if (lstatSync(join(dir, name), { throwIfNoEntry: false })) return join(dir, name);
  try {
    const hit = readdirSync(dir).find((n) => (BUN_PATH_CONFIGS as readonly string[]).includes(n.toLowerCase()));
    return hit ? join(dir, hit) : null;
  } catch {
    return null;
  }
}

function isPlayFolder(dir: string): boolean {
  const state = join(dir, "state.json");
  if (!existsSync(state)) return false;
  try {
    if (!statSync(state).isFile()) return true;
    return readFileSync(state, "utf8").includes(PLAY_STATE_MARK);
  } catch {
    return true; // unreadable: assume it is one
  }
}

/** `<factory>/onboarding`, by the factory.yaml beside it. */
const isOnboardingFolder = (dir: string): boolean => basename(dir) === "onboarding" && existsSync(join(dirname(dir), "factory.yaml"));

/** `name` as a glob that matches it in any letter case: `[tT][sS]…`. */
export const anyCase = (name: string): string => name.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);

/**
 * playConfigFile in POSIX sh, for the launchers: it has to run before Bun does. `gw_planted` succeeds when Bun must not
 * start in the current folder and leaves the message in gw_text; `gw_refuse "$@"` prints it, for `gw clay` in the JSON
 * envelope clayx uses, and exits 77 like every clayx refusal (EXIT_DENIED). When the current folder can't be read the
 * check passes: Bun can't start there either. scripts/install.sh and herdr-plugin/bin/gw-plugin can't import this, so
 * they carry copies, and test/bun-start.test.ts keeps the copies the same.
 */
export const PLAY_GUARD_CHECK_SH = `gw_planted() {
  gw_at=$(pwd -P 2>/dev/null; echo x)
  gw_at=\${gw_at%?x}
  case "$gw_at" in /*) ;; *) return 1 ;; esac
  gw_at=\${gw_at%/}
  gw_file=
  while :; do
    if [ -z "$gw_file" ]; then
      for gw_f in ${BUN_PATH_CONFIGS.map((n) => `"$gw_at/${n}"`).join(" ")} ${BUN_PATH_CONFIGS.map((n) => `"$gw_at"/${anyCase(n)}`).join(" ")}; do
        if [ -e "$gw_f" ] || [ -L "$gw_f" ]; then gw_file=$gw_f; break; fi
      done
    fi
    if [ -n "$gw_file" ] && [ "\${gw_at##*/}" = onboarding ] && [ -e "\${gw_at%/*}/factory.yaml" ]; then break; fi
    if [ -n "$gw_file" ] && [ -e "$gw_at/state.json" ]; then
      [ -f "$gw_at/state.json" ] || break
      gw_rc=0
      grep -q '${PLAY_STATE_MARK.replace(".", "\\.")}' "$gw_at/state.json" 2>/dev/null || gw_rc=$?
      [ "$gw_rc" = 1 ] || break
    fi
    [ -n "$gw_at" ] || return 1
    gw_at=\${gw_at%/*}
  done
  gw_file=$(printf '%s\\n' "$gw_file" | LC_ALL=C sed -e ':a' -e '$!{' -e 'N' -e 'ba' -e '}' -e 's/[[:cntrl:]]/?/g')
  gw_text="${PLAY_CONFIG_WHY} $gw_file, ${PLAY_CONFIG_NEXT}."
}
`;

export const PLAY_GUARD_SH = `${PLAY_GUARD_CHECK_SH}gw_refuse() {
  case "\${1:-}" in
    clay | clay-read)
      gw_text=$(printf '%s\\n' "$gw_text" | LC_ALL=C sed -e 's/\\\\/\\\\\\\\/g' -e 's/"/\\\\"/g')
      printf '{"error":{"code":"${PLAY_CONFIG_CODE}","message":"%s","details":{"retryable":false,"hint":"${PLAY_CONFIG_HINT}"}}}\\n' "$gw_text" >&2 ;;
    *) printf 'gw: %s\\n' "$gw_text" >&2 ;;
  esac
  exit 77
}
`;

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
  if (!isThere(path)) throw new FactoryError(`Unknown client "${id}". Run \`gw client add ${id}\`.`);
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
  return readdirSync(dir).filter((d) => isThere(join(dir, d, "client.yaml"))).sort();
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
  // or .env file from there (ORCHID-332), so the shim pins Greenware's own config and skips .env files. No flag does
  // that for a tsconfig.json, so the shim refuses to start Bun over one (ORCHID-720).
  const body = `#!/bin/sh\n${PLAY_GUARD_SH}if gw_planted; then gw_refuse "$@"; fi\nexec bun ${BUN_RUN_FLAGS.map((a) => `"${a}"`).join(" ")} "${join(PACKAGE_ROOT, "src", "cli", "main.ts")}" "$@"\n`;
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

