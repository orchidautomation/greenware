/**
 * The blueprint set: the blueprints Greenware ships (`<package>/blueprints/`) plus the factory's own
 * (`<factory>/blueprints/`). A factory blueprint with the same id as a shipped one replaces it for that factory.
 *
 * Every reader goes through here: stage prompts, the decompose validator, the per-play context snapshot and
 * onboarding. Nothing else lists a blueprints folder. `gw update` replaces the package only, so a factory's
 * blueprints are never touched by an update.
 *
 * API (kept small on purpose; ORCHID-256 and ORCHID-257 build on it):
 * - `resolveBlueprints(factoryRoot)`: the set, sorted by id.
 * - `factoryBlueprintsDir(factoryRoot)`: where a factory keeps its own (the folder a promoted blueprint goes to).
 * - `snapshotBlueprints(factoryRoot, dest)`: copy the set into a context folder and record each id's source.
 * - `blueprintFiles(dir)` / `undeclaredFiles(dir)`: what of a blueprint's folder reaches plays, and what stays behind.
 * - `readBlueprintSnapshot(dest)`: what a snapshot recorded (which blueprints a play's stages saw, from where).
 * - `blueprintHash(dir)` / `snapshotVersion(dest, id)`: the version of a blueprint a play used (ORCHID-256).
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { PACKAGE_ROOT } from "./factory.ts";
import { writeJson } from "./fsutil.ts";

export type BlueprintSource = "package" | "factory";

export interface Blueprint {
  /** The folder name; what breakdown.json's `blueprint` names. */
  id: string;
  /** The blueprint.md heading, without the "Blueprint:" prefix and the trailing (`id`). */
  title: string;
  source: BlueprintSource;
  /** The folder holding blueprint.md. */
  dir: string;
  /** A factory blueprint whose id is also shipped in the package (the factory one wins). */
  overrides: boolean;
}

/** One entry of a snapshot's index.json: a Blueprint without its machine-local folder. */
export type SnapshotEntry = Omit<Blueprint, "dir">;

export const PACKAGE_BLUEPRINTS_DIR = join(PACKAGE_ROOT, "blueprints");

/** The index a snapshot writes next to the blueprint folders. Not a folder, so never a blueprint id. */
export const SNAPSHOT_INDEX = "index.json";

export function factoryBlueprintsDir(factoryRoot: string): string {
  return join(factoryRoot, "blueprints");
}

/** Folders under `root` holding a blueprint.md. Dot-folders are skipped (a factory may keep `.drafts/`). */
function idsIn(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((id) => !id.startsWith(".") && statSync(join(root, id)).isDirectory() && existsSync(join(root, id, "blueprint.md")))
    .sort();
}

function titleOf(dir: string, id: string): string {
  const first = readFileSync(join(dir, "blueprint.md"), "utf8").split("\n").find((l) => l.startsWith("# "));
  if (!first) return id;
  return first.slice(2).replace(/^Blueprint:\s*/i, "").replace(/\s*\(`[^`]*`\)\s*$/, "").trim() || id;
}

/**
 * The blueprints a factory's plays may use, sorted by id. `factoryRoot` null: the shipped set only.
 * A factory id equal to a shipped id replaces the shipped one (`overrides: true`).
 */
export function resolveBlueprints(factoryRoot: string | null): Blueprint[] {
  const shipped = new Set(idsIn(PACKAGE_BLUEPRINTS_DIR));
  const byId = new Map<string, Blueprint>();
  for (const id of shipped) {
    const dir = join(PACKAGE_BLUEPRINTS_DIR, id);
    byId.set(id, { id, title: titleOf(dir, id), source: "package", dir, overrides: false });
  }
  if (factoryRoot) {
    const root = factoryBlueprintsDir(factoryRoot);
    for (const id of idsIn(root)) {
      const dir = join(root, id);
      byId.set(id, { id, title: titleOf(dir, id), source: "factory", dir, overrides: shipped.has(id) });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Promote's draft and scrub report, or anything named like one: a person hasn't reviewed it, so no play ever gets it. */
const UNREVIEWED = /(?:^|[.-])draft\.[^.]+$|^scrub-report\.md$/i;
/** A markdown link's target: `[text](notes.md)`, `[text](<my notes.md> "title")`. */
const LINK_TARGET = /\]\(\s*(?:<([^<>\n]+)>|([^\s()<>]+))(?:\s+["'(][^\n]*?["')])?\s*\)/g;

/**
 * The files of a blueprint folder that belong to the blueprint, sorted: blueprint.md and each file inside the folder it
 * links to (`[notes](notes.md)`). A folder is shared by every client's plays, so nothing else in it is copied or
 * hashed: a waiting draft, its scrub report or a note someone left there stays in the factory.
 */
export function blueprintFiles(dir: string): string[] {
  const files = new Set(["blueprint.md"]);
  for (const m of readFileSync(join(dir, "blueprint.md"), "utf8").matchAll(LINK_TARGET)) {
    let target = (m[1] ?? m[2]!).split("#")[0]!;
    try {
      target = decodeURIComponent(target);
    } catch {
      // Not URL-encoded: the name as written.
    }
    const path = posix.normalize(target);
    if (!target || path.startsWith("/") || path.split("/").some((x) => x.startsWith("."))) continue;
    const at = join(dir, path);
    if (!statSync(at, { throwIfNoEntry: false })?.isFile()) continue;
    if (!UNREVIEWED.test(basename(path)) && !UNREVIEWED.test(basename(realpathSync(at)))) files.add(path);
  }
  return [...files].sort();
}

/** What else is in a blueprint's folder, sorted: files no play gets. */
export function undeclaredFiles(dir: string): string[] {
  const declared = new Set(blueprintFiles(dir));
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((p) => p.replaceAll("\\", "/"))
    // Its golden example has its own rules on who gets it (golden-examples.ts).
    .filter((p) => !declared.has(p) && !p.startsWith("example/") && statSync(join(dir, p), { throwIfNoEntry: false })?.isFile())
    .sort();
}

/**
 * Copy the factory's blueprint set into `dest` (replacing what was there): one folder per id holding its
 * `blueprintFiles`, plus
 * `index.json` recording each id's title, source and whether it overrides a shipped one. Returns the set.
 */
export function snapshotBlueprints(factoryRoot: string | null, dest: string): Blueprint[] {
  const set = resolveBlueprints(factoryRoot);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const b of set) {
    for (const file of blueprintFiles(b.dir)) {
      const to = join(dest, b.id, file);
      mkdirSync(dirname(to), { recursive: true });
      // copyFile follows a symlink: the copy is the file's content, never a link out of the play.
      copyFileSync(join(b.dir, file), to);
    }
  }
  writeJson(join(dest, SNAPSHOT_INDEX), { blueprints: set.map(({ dir: _, ...entry }) => entry) });
  return set;
}

/** What a snapshot recorded, or null when `dest` has no index (no snapshot, or one older than this module). */
export function readBlueprintSnapshot(dest: string): SnapshotEntry[] | null {
  try {
    const raw = JSON.parse(readFileSync(join(dest, SNAPSHOT_INDEX), "utf8")) as { blueprints?: SnapshotEntry[] };
    return Array.isArray(raw.blueprints) ? raw.blueprints : null;
  } catch {
    return null;
  }
}

/** The blueprint ids with a folder in a snapshot (or any blueprints folder). */
export function blueprintIdsIn(dir: string): string[] {
  return idsIn(dir);
}

/** Which version of a blueprint a play used: where it came from and a hash of its files' content. */
export interface BlueprintVersion {
  source: BlueprintSource;
  hash: string;
}

/**
 * A short content hash of a blueprint: the path (relative, sorted) and bytes of each of its `blueprintFiles`, symlinks
 * followed (as a snapshot copies them). Two folders with the same files hash the same wherever they sit, so a play's
 * snapshot copy and the factory folder it came from agree until someone edits the blueprint; a draft waiting beside it
 * is no edit.
 */
export function blueprintHash(dir: string): string {
  const h = createHash("sha256");
  for (const file of blueprintFiles(dir)) h.update(`${file}\0`).update(readFileSync(join(dir, file))).update("\0");
  return h.digest("hex").slice(0, 12);
}

/** The version of `id` a snapshot holds (its source from index.json, its hash from the copied folder), or null when it has none. */
export function snapshotVersion(dest: string, id: string): BlueprintVersion | null {
  const entry = readBlueprintSnapshot(dest)?.find((b) => b.id === id);
  if (!entry || !existsSync(join(dest, id, "blueprint.md"))) return null;
  return { source: entry.source, hash: blueprintHash(join(dest, id)) };
}
