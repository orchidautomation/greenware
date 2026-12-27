import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument } from "yaml";
import { z } from "zod";
import { isThere } from "./disk.ts";
import { closest, FactoryError, readYaml, UsageError, writeAtomic, writeYaml, zodIssues } from "./fsutil.ts";
import { writeFactoryGuide } from "./factory-guide.ts";
import { SLACK_ENV } from "./notice-channels.ts";
import { printable, shellArg } from "./printable.ts";
import { refuseSecrets, shownBack } from "./secrets.ts";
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
export const PLAY_STATE_MARK = "greenware.play/";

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

/** A "there is no such thing" error whose own words don't say so to the CLI's error codes. */
export class NotFoundError extends FactoryError {
  readonly code = "not_found";
}

/** The person's home folder. Without HOME (some cron jobs, a bare `env -i`) a path under it would become a folder named "~". */
export function homeDir(): string {
  const home = process.env.HOME;
  if (!home) throw new FactoryError("HOME isn't set, so gw can't tell where to keep its own files: set HOME to your home folder (or GREENWARE_STATE_DIR to a folder for gw) and run this again.");
  return home;
}

/** Per-user Greenware state (the remembered factory, the Clay CLI install). GREENWARE_STATE_DIR overrides. */
export function stateDir(): string {
  return process.env.GREENWARE_STATE_DIR || join(homeDir(), ".greenware");
}

/** Remember `root` as the user's factory, so gw works from any folder. */
export function rememberFactory(root: string): void {
  mkdirSync(stateDir(), { recursive: true });
  writeAtomic(join(stateDir(), "factory"), `${resolve(root)}\n`);
}

function rememberedPath(): string | null {
  const p = join(stateDir(), "factory");
  return existsSync(p) ? readFileSync(p, "utf8").trim() || null : null;
}

/** The factory `gw init` or `gw start` last set up, if it still exists. */
export function rememberedFactory(): string | null {
  const root = rememberedPath();
  return root && existsSync(join(root, "factory.yaml")) ? root : null;
}

/** Where the remembered factory was, when it isn't there any more (moved, renamed, on a disk that isn't mounted). */
export function lostFactory(): string | null {
  const root = rememberedPath();
  return root && !existsSync(join(root, "factory.yaml")) ? root : null;
}

/** What to run when the remembered factory is gone. A renamed folder is usually still beside its old place: name it when there is exactly one. */
export function lostFactoryMessage(was: string): string {
  let beside: string[] = [];
  try {
    beside = readdirSync(dirname(was)).map((d) => join(dirname(was), d)).filter((d) => existsSync(join(d, "factory.yaml")));
  } catch {
    /* its parent is gone too */
  }
  const now = beside.length === 1 ? shellArg(beside[0]!) : "<its new folder>";
  return `Your factory was at ${printable(was)}, but it isn't there now. If you moved it, point gw at its new place.\nnext: gw init ${now} --remember`;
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
  if (!root) {
    const was = process.env.GW_HOME ? null : lostFactory();
    if (was) throw new NotFoundError(lostFactoryMessage(was));
    throw new FactoryError("No factory yet. Run `gw start` to set one up (or `gw init <folder>`).");
  }
  return factoryAt(root);
}

/** The factory in this folder, with its settings as factory.yaml has them now. */
export function factoryAt(root: string): Factory {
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
# Clay logins (one per client), under any name one was given
clients/*/.clay/
clients/*/.clay*/
clients/*/clay-login/
# Holdout data: often personal data, and only Verify may see it
clients/*/gold/
# Suppression lists (customer domains, do-not-contact emails): client data
clients/*/suppression/
# Sales reps' names and work emails (to share them, delete this line and the .gitignore in the folder)
clients/*/reps/
# Spend ledgers and run records (large, operational)
clients/*/ledger.jsonl
# The engine's signing secret, cache and gw shim
.greenware/
# Results: the people and companies a play found (the rest of deliverables/ is yours to commit)
plays/*/*/deliverables/*.csv
plays/*/*/deliverables/results.json
plays/*/*/results.json
plays/*/*/.table-export-*/
# Rows a person gave to test with, and what Verify read back
plays/*/*/test-rows/
plays/*/*/evidence/
# What Build sent to Clay (it can hold a suppression list); graph.json is what it built, without private data
plays/*/*/build/*
!plays/*/*/build/graph.json
# Data files, wherever they are: lists of customers, companies and people (events.jsonl, a play's history, is yours to commit)
*.[cC][sS][vV]
*.[cC][sS][vV].*
*.[tT][sS][vV]
*.[xX][lL][sS]
*.[xX][lL][sS][xXmMbB]
*.numbers
*.ndjson
*.parquet
plays/*/*/*/**/*.jsonl
plays/*/*/[!e]*.jsonl
plays/*/*/e[!v]*.jsonl
*results.json
*results[-_.0-9]*[0-9].json
*rows.json
*rows[-_.0-9]*[0-9].json
*records.json
*records[-_.0-9]*[0-9].json
*people.json
*people[-_.0-9]*[0-9].json
*contacts.json
*contacts[-_.0-9]*[0-9].json
*leads.json
*leads[-_.0-9]*[0-9].json
*accounts.json
*accounts[-_.0-9]*[0-9].json
# Per-stage context snapshots (copies of client files and knowledge)
plays/*/*/.greenware/
# Onboarding and shortlist work folders (raw web pages and Clay facts)
onboarding/
# Hand-written setup scripts, if any
prereqs/
.env
.env.*
# Half-written files
*.tmp
`;

/** A pattern with a slash inside it means the same with one in front. Git drops spaces after either, and keeps those before. */
const ignorePattern = (line: string) => line.replace(/[ \t]+$/, "").replace(/^\/(?=[^/]+\/[^/])/, "");

/**
 * The lines of FACTORY_GITIGNORE this factory's .gitignore lacks: all of them when it has no such file. It compares
 * lines, for when there is no git to ask; `gw doctor` asks git (src/cli/ignore-lines.ts).
 */
export function missingIgnores(root: string): string[] {
  const path = join(root, ".gitignore");
  const have = new Set(existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/).map(ignorePattern) : []);
  return FACTORY_GITIGNORE.split("\n").filter((line) => line && !line.startsWith("#") && !have.has(line));
}

const BUILD_FILES = "plays/*/*/build/*";
const BUILT = "plays/*/*/build/graph.json";

/** What a pattern this factory needs, and FACTORY_GITIGNORE lacks, is for. */
const LOGIN_NOTE = "# The folder a client's Clay login is kept in (clayConfigHome in its client.yaml)";

/**
 * Give the factory's .gitignore the lines it lacks, and return them. A file that is already there is the person's: it
 * keeps every byte, and the new lines go at the end (last wins in git, so nothing above can let a login back in; that
 * is also why `patterns` may name one the file has already). A link is never written through: git doesn't read a
 * .gitignore that is one, and what it points to may be another project's.
 */
export function addMissingIgnores(root: string, patterns: readonly string[] = missingIgnores(root)): string[] {
  const path = join(root, ".gitignore");
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const at = shellArg(path);
    throw new FactoryError(`${path} is a link, and git doesn't read a .gitignore through one, so nothing in it counts. Put the file itself there: cp ${at} ${shellArg(`${path}.new`)} && mv ${shellArg(`${path}.new`)} ${at}`);
  }
  // The last line that matches wins, so what a line leaves in goes after it, there already or not.
  if (patterns.includes(BUILD_FILES) && !patterns.includes(`!${BUILT}`)) patterns = [...patterns, `!${BUILT}`];
  const own = FACTORY_GITIGNORE.split("\n").filter(Boolean);
  const more = patterns.filter((p) => !own.includes(p));
  const made = !existsSync(path);
  if (made) writeAtomic(path, FACTORY_GITIGNORE);
  const text = readFileSync(path, "utf8");
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const add: string[] = [];
  let notes: string[] = [];
  for (const line of more.length ? [...own, LOGIN_NOTE, ...more] : own) {
    if (line.startsWith("#")) {
      notes.push(line);
      continue;
    }
    // A pattern brings the comment above it; a comment whose patterns are all there already stays out.
    if (patterns.includes(line) && !(made && own.includes(line))) add.push(...notes.filter((n) => !have.has(n)), line);
    notes = [];
  }
  if (add.length) appendFileSync(path, `${text && !text.endsWith("\n") ? "\n" : ""}${text.trim() ? "\n" : ""}${add.join("\n")}\n`);
  return [...patterns];
}

/**
 * Where a client's Clay login is kept, from the factory's root, when that is inside the factory; null outside it. Every
 * Clay call signs in from there, so git must ignore it.
 */
export function loginFolder(f: Factory, client: ClientConfig): string | null {
  const home = resolve(clayConfigHome(f, client));
  // Where its files land says more than its name: a link outside the factory, or one git ignores, can lead to plays/.
  return insideFactory(f, followLinks(home)) ?? insideFactory(f, home);
}

/** A path from the factory's root, or null when it is outside it. */
function insideFactory(f: Factory, home: string): string | null {
  const root = resolve(f.root);
  const factory = folderId(root);
  // The folder itself, by whatever path it is reached: a link, or another spelling of its name.
  for (let at = home; ; at = dirname(at)) {
    if (at === root || (factory !== null && folderId(at) === factory)) return relative(at, home).split(sep).join("/");
    if (dirname(at) === at) return null;
  }
}

/** A path with each link in it followed, also where nothing exists yet. Not realpathSync, for the reason below. */
function followLinks(path: string): string {
  const left = resolve(path).split(sep).slice(1);
  let at = parse(resolve(path)).root;
  for (let links = 0; left.length; ) {
    const next = join(at, left.shift()!);
    let target: string | null = null;
    try {
      target = readlinkSync(next);
    } catch {
      /* no link, or nothing there */
    }
    if (target === null) at = next;
    else if (++links > 40) return path; // a link to itself
    else {
      const to = resolve(at, target);
      left.unshift(...to.split(sep).slice(1));
      at = parse(to).root;
    }
  }
  return at;
}

/**
 * Which folder a path leads to, or null when nothing is there yet or it can't be read. Not its real path: Bun's
 * realpathSync says a folder with a backslash in its path doesn't exist.
 */
function folderId(path: string): string | null {
  try {
    const s = statSync(path);
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

/** The folders FACTORY_GITIGNORE keeps a login out of git in. */
const LOGIN_FOLDER = /^clients\/[^/]+\/(?:\.clay[^/]*|clay-login)(?:\/|$)/;

export function initFactory(root: string, opts: { runner?: FactoryConfig["runner"]; clay?: FactoryConfig["clay"] } = {}): Factory {
  const path = join(root, "factory.yaml");
  if (existsSync(path)) throw new FactoryError(`factory.yaml already exists in ${root}`);
  // Tier models and effort written out, so a new factory.yaml shows what there is to change.
  const config = FactoryConfig.parse({ schema: "greenware.factory/v1", models: DEFAULT_MODELS, agents: { effort: DEFAULT_EFFORT }, ...opts });
  mkdirSync(join(root, "clients"), { recursive: true });
  mkdirSync(join(root, "plays"), { recursive: true });
  // First: a folder with a factory.yaml counts as set up, so it must not exist before its logins are kept out of git.
  addMissingIgnores(root);
  writeYaml(path, config);
  // The map for any agent that opens the folder (ORCHID-753).
  writeFactoryGuide(root);
  return { root, config };
}

export function clientDir(f: Factory, id: string): string {
  return join(f.root, "clients", id);
}

/** The client a person named: its id in any letter case, or null. */
export function findClient(f: Factory, typed: string): string | null {
  const id = typed.trim().replace(/\/+$/, "").toLowerCase();
  return listClients(f).find((c) => c === id) ?? null;
}

/** Every way a person may write a client: its display name, its id and its domain. Printable, longest first. */
export function clientNames(f: Factory, id: string): string[] {
  let client: ClientConfig | null = null;
  try {
    // Read directly: loadClient's own error asks for these names.
    client = readYaml(join(clientDir(f, id), "client.yaml"), ClientConfig);
  } catch {
    /* unreadable: its folder name still counts */
  }
  const names = [client?.name, id, client?.domain].flatMap((n) => (n && printable(n) ? [printable(n)] : []));
  return [...new Map(names.map((n) => [n.toLowerCase(), n])).values()].sort((a, b) => b.length - a.length);
}

/** A name the way it is compared: any letter case, and a space, a dash and an underscore are the same. */
export function nameKey(name: string): string {
  return printable(name.normalize("NFKC")).toLowerCase().replace(/[\s_\p{Pd}]+/gu, " ").trim();
}

/**
 * The clients a mistyped name may have meant (`amce`, "Acme Corp", acme.com): one when it is clear, none when nothing is
 * close, and all of them when they fit equally well, so nothing is suggested by the order of a folder.
 */
export function nearestClients(f: Factory, typed: string): string[] {
  const text = nameKey(typed);
  if (!text) return [];
  const ids = listClients(f);
  const named = ids.filter((id) => clientNames(f, id).some((n) => nameKey(n) === text));
  if (named.length) return named;
  const best = closest(text, ids.map(nameKey));
  // As close as the best: `closest` keeps the first of two equals, so put each in front of it.
  return best === null ? [] : ids.filter((id) => closest(text, [nameKey(id), best]) === nameKey(id));
}

/** "acme, globex", cut to a readable number of them. */
export function clientsInWords(ids: string[], max = 10): string {
  return ids.length > max ? `${ids.slice(0, max).join(", ")} and ${ids.length - max} more (gw client list)` : ids.join(", ");
}

/** The client a command names, in any letter case. Unknown: the same error loadClient gives. */
export function resolveClient(f: Factory, typed: string): string {
  return findClient(f, typed) ?? loadClient(f, typed).id;
}

function unknownClient(f: Factory, id: string): FactoryError {
  const shown = shownBack(id);
  const near = nearestClients(f, id);
  if (near.length) return new FactoryError(`Unknown client "${shown}". Did you mean ${near.join(" or ")}?`);
  // An id `gw client add` would refuse can't name a client, so don't send anyone there.
  if (!ClientConfig.shape.id.safeParse(id).success) {
    return new FactoryError(
      `Unknown client "${shown}": that isn't a valid client id. Client ids are lowercase letters, digits and dashes, starting with a letter or digit, e.g. "acme". \`gw client list\` shows your clients.`,
    );
  }
  const ids = listClients(f);
  return new FactoryError(`Unknown client "${shown}". ${ids.length ? `Your clients: ${clientsInWords(ids)}` : "There are no clients yet"}. To add it, run \`gw client add ${id}\`.`);
}

/** The client's config. The id must be exact: paths are built from what the caller passed, so a typed name goes through resolveClient first. */
export function loadClient(f: Factory, id: string): ClientConfig {
  // Checking the id first keeps one like ../acme from reading a client.yaml outside clients/.
  if (!ClientConfig.shape.id.safeParse(id).success) throw unknownClient(f, id);
  const path = join(clientDir(f, id), "client.yaml");
  if (!isThere(path)) throw lostClients(f).includes(id) ? new FactoryError(`${path} is missing, though the rest of the client is there. Restore it from git.`) : unknownClient(f, id);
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

/** Whether a word is the exact id of a client here, without reading the others. */
export const isClient = (f: Factory, id: string): boolean => ClientConfig.shape.id.safeParse(id).success && isThere(join(clientDir(f, id), "client.yaml"));

export function listClients(f: Factory): string[] {
  const dir = join(f.root, "clients");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => isThere(join(dir, d, "client.yaml"))).sort();
}

/** Client folders without the client.yaml that made them one: other files of the client, or its plays, are still there. Damaged, not gone. */
export function lostClients(f: Factory): string[] {
  const dir = join(f.root, "clients");
  const isLost = (id: string) => {
    if (!ClientConfig.shape.id.safeParse(id).success || isClient(f, id) || !statSync(join(dir, id), { throwIfNoEntry: false })?.isDirectory()) return false;
    return existsSync(join(f.root, "plays", id)) || readdirSync(join(dir, id)).some((x) => x === "client.yaml" || LEFTOVERS.some(([name]) => name.test(x)));
  };
  return existsSync(dir) ? readdirSync(dir).filter(isLost).sort() : [];
}

export function clayConfigHome(f: Factory, client: ClientConfig): string {
  const p = client.clayConfigHome.replace(/^~(?=$|\/)/, () => homeDir());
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

/**
 * Why a new client or play can't have this id, or null when it can. A play's lock, log and settings files are named
 * `<client>--<play>`, so an id holding "--", or ending in "-", could name another client's files: a/b--c and a--b/c did.
 * Ids that already exist still load; only new ones are held to this.
 */
export function newIdProblem(id: string): string | null {
  if (!ClientConfig.shape.id.safeParse(id).success) return "ids are lowercase letters, digits and dashes, starting with a letter or digit";
  if (id.includes("--") || id.endsWith("-")) return "an id can't hold two dashes in a row or end in a dash";
  return null;
}

/** What an earlier client left behind, in a person's words, by the file or folder it is in. */
const LEFTOVERS: readonly [RegExp, string][] = [
  [/^\.clay|^clay-login$/, "a Clay login"],
  [/^suppression$/, "suppression lists"],
  [/^gold$/, "golden records"],
  [/^ledger\.jsonl$/, "a spend ledger"],
  [/^standards\./, "standards"],
  [/^decisions\.|^answers\./, "decisions and answers"],
  [/^CLAUDE\./, "client context"],
];

/**
 * Refuse an id whose folders are still there from a client that is gone: a new one would silently sign in as it, reach
 * and suppress by its lists, and spend on its ledger. Nothing is deleted or moved; the person decides.
 */
function refuseLeftovers(f: Factory, id: string, domain: string | undefined): void {
  const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => n !== ".DS_Store" && !(statSync(join(dir, n), { throwIfNoEntry: false })?.isDirectory() && !entries(join(dir, n)).length)) : []); // an empty folder holds nothing of theirs
  const files = entries(clientDir(f, id));
  const playsDir = join(f.root, "plays", id);
  const plays = existsSync(playsDir);
  if (!files.length && !plays) return;
  const n = entries(playsDir).length;
  const kinds = LEFTOVERS.filter(([name]) => files.some((x) => name.test(x))).map(([, what]) => what);
  const found = [...(kinds.length || !files.length ? kinds : [`${files.length} ${files.length === 1 ? "file" : "files"}`]), ...(plays ? [`${n} ${n === 1 ? "play" : "plays"}`] : [])];
  const where = [...(files.length ? [`clients/${id}`] : []), ...(plays ? [`plays/${id}`] : [])];
  let free = 2;
  while (existsSync(clientDir(f, `${id}-${free}`)) || existsSync(join(f.root, "plays", `${id}-${free}`))) free++;
  throw new FactoryError(
    `${where.join(" and ")} ${where.length > 1 ? "are" : "is"} left from an earlier client (${found.join(", ")}), and a new ${id} would take it over, so nothing was added. Move ${where.length > 1 ? "them" : "it"} out of the factory first, or use another id.\nnext: gw client add ${id}-${free} --domain ${domain ?? "<company.com>"}`,
  );
}

export function addClient(
  f: Factory,
  input: { id: string; name?: string; domain?: string; clayWorkspaceId?: string | null; clayConfigHome?: string },
): ClientConfig {
  const { id } = input;
  refuseSecrets(id, "This id");
  const problem = newIdProblem(id);
  if (problem) {
    throw new UsageError(`"${printable(id)}" can't be a client id: ${problem}.\nnext: gw client add ${cleanClientId(id) || "<id>"} --domain <company.com>`);
  }
  const domain = input.domain ? clientDomain(input.domain, `gw client add ${id}`) : undefined;
  const dir = clientDir(f, id);
  if (existsSync(join(dir, "client.yaml"))) throw new FactoryError(`Client "${input.id}" already exists.`);
  refuseLeftovers(f, id, domain);
  const client = ClientConfig.parse({
    schema: "greenware.client/v1",
    id: input.id,
    name: input.name ?? input.id,
    ...(domain ? { domain } : {}),
    clayWorkspaceId: input.clayWorkspaceId ?? null,
    ...(input.clayConfigHome ? { clayConfigHome: input.clayConfigHome } : {}),
  });
  const login = loginFolder(f, client);
  if (login !== null && !LOGIN_FOLDER.test(login)) {
    throw new UsageError(
      `--clay-config-home ${shownBack(client.clayConfigHome)} would put ${id}'s Clay login in ${login ? `${printable(login)}/ in the factory` : "the factory folder itself"}, where git would commit it. Name it .clay-<something>, which git ignores, or give a folder outside the factory.\nnext: gw client add ${id}${domain ? ` --domain ${domain}` : ""} --clay-config-home .clay-login`,
    );
  }
  mkdirSync(join(dir, "gold"), { recursive: true });
  writeYaml(join(dir, "client.yaml"), client);
  writeAtomic(join(dir, "CLAUDE.md"), CLIENT_CLAUDE_MD(client.name));
  writeAtomic(
    join(dir, "gold", "README.md"),
    "# Gold sets (holdouts)\n\nLabeled records the Verify stage scores against. The Build stage cannot read this folder.\n\n- `closed_won.csv`: domain, close_date\n- `known_bad.csv`: domain, reason\n- `good_contacts.csv`: domain, title, linkedin_url\n",
  );
  return client;
}

/** "https://www.Acme.com/pricing" -> "acme.com"; "münchen.de" -> "xn--mnchen-3ya.de", the form the web itself uses. */
export function normalizeDomain(input: string): string {
  const host = input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/^www\./, "");
  // Letters, digits, dots and dashes only: "jürgen@acme.com" is an address, and a URL would read acme.com out of it.
  if (!/[^\u0000-\u007f]/.test(host) || !/^[\p{L}\p{N}\p{M}.。-]+$/u.test(host)) return host;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return host;
  }
}

/** A typed domain as client.yaml stores it, or null when it isn't one ("acmecom", "not a domain"). */
export function parseDomain(input: string): string | null {
  const domain = normalizeDomain(input);
  return ClientConfig.shape.domain.safeParse(domain).success ? domain : null;
}

/** parseDomain for a command: `command` is what to run again with a real one. */
function clientDomain(input: string, command: string): string {
  const domain = parseDomain(input);
  if (!domain) throw new UsageError(`"${printable(input)}" isn't a web domain; one looks like acme.com.\nnext: ${command} --domain <company.com>`);
  return domain;
}

/** What a person typed as a client id, made into one: "Beta Corp" -> "beta-corp", "Café" -> "cafe". Empty when nothing is left. */
export function cleanClientId(typed: string): string {
  return typed
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function saveClient(f: Factory, client: ClientConfig): ClientConfig {
  if (client.domain !== undefined) clientDomain(client.domain, `gw client research ${client.id}`);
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
 * The line gw types into an agent's Herdr pane before its agent starts, for what `~/.zshrc` or `~/.bashrc` may have set:
 * it empties the Slack address, which no agent gets, and puts `<factory>/.greenware/bin` back ahead of `~/.local/bin`.
 * An empty value and not `unset`, which fish doesn't have. The shell runs it before it reads the agent's own line. A
 * startup file that asks something can swallow part of it, so the agent's settings empty the address too (headless.ts).
 */
export function shimExportCommand(f: Factory): string {
  const bin = ensureShim(f);
  return `export ${SLACK_ENV}=; export PATH='${bin.replaceAll("'", "'\\''")}':"$PATH"`;
}

