import { type Dirent, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "./factory.ts";
import { type PlayRef, playDir } from "./play.ts";

/**
 * How a window that stays open (the board, a play's window) knows there is something new to read (ORCHID-742). It
 * compares the files' times and sizes and reads a file only when one moved. No fs.watch: it behaves differently on
 * macOS and on network folders, and misses what happened while a computer slept; a file's time doesn't.
 */

/** Everything is read again this often, whatever the times say: for a disk that keeps coarse ones, and for "9m" on screen. */
export const FULL_READ_MS = 30_000;

/** Numbers kept per path: a replaced file has a new inode, an edited one a new time or size. */
const PER_PATH = 4;

export class Changes {
  private paths: string[] = [];
  private seen = new Float64Array(0);
  private key: string | null = null;
  private readAt = 0;

  /**
   * `list` names the files and folders to look at. It is asked again only when one of them moved, so it names the folders
   * whose files it lists: a file added or removed moves its folder's time. `keyOf` is anything else that calls for a read.
   */
  constructor(
    private readonly list: () => string[],
    private readonly keyOf: () => string = () => "",
    private readonly fullReadMs = FULL_READ_MS,
  ) {}

  /**
   * Whether to read again. The caller reads after this returns, never before: what changes during the read then
   * differs from what was seen here, and the next look finds it.
   *
   * This runs every second in every open window, so an idle look makes no strings or lists: on a big heap, what those
   * leave behind costs a full garbage collection each second, ten times the look itself.
   */
  due(now = Date.now()): boolean {
    const key = this.keyOf();
    // A clock set back counts as time passed.
    const slow = now < this.readAt || now - this.readAt >= this.fullReadMs;
    if (this.key === key && !slow && !this.moved()) return false;
    this.key = key;
    this.readAt = now;
    this.paths = this.list();
    this.seen = new Float64Array(this.paths.length * PER_PATH);
    this.moved();
    return true;
  }

  /** Whether any path differs from what was seen, keeping what is seen now. */
  private moved(): boolean {
    let moved = false;
    for (let i = 0; i < this.paths.length; i++) {
      const s = statOf(this.paths[i]!);
      const at = i * PER_PATH;
      moved = this.keep(at, s?.ino ?? -1) || moved;
      moved = this.keep(at + 1, s?.size ?? -1) || moved;
      moved = this.keep(at + 2, s?.mtimeMs ?? -1) || moved;
      moved = this.keep(at + 3, s?.ctimeMs ?? -1) || moved;
    }
    return moved;
  }

  private keep(at: number, value: number): boolean {
    if (this.seen[at] === value) return false;
    this.seen[at] = value;
    return true;
  }
}

function statOf(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined; // a folder this user can't open: the read says so
  }
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** A folder and everything in it. */
function tree(dir: string, skip: (name: string) => boolean): string[] {
  return [dir, ...entries(dir).flatMap((e) => (skip(e.name) ? [] : e.isDirectory() ? tree(join(dir, e.name), skip) : [join(dir, e.name)]))];
}

/** A client's own files, but not its Clay login (a dot folder). */
const clientFiles = (f: Factory, client: string): string[] => tree(clientDir(f, client), (name) => name.startsWith("."));

/** The engine's records outside the play folders that a view shows. They are replaced whole, which moves the folder's time. */
const RECORDS = ["check", "signal-creates", "function-publish", "golive", "search-runs", "segment-saves"];
const recordFolders = (f: Factory, client: string): string[] => RECORDS.map((name) => join(f.root, ".greenware", name)).flatMap((dir) => [dir, join(dir, client)]);

/**
 * All that one play's window shows: every file of the play and of its client. Not the copies a stage starts from
 * (`.greenware/context`), most of the files there are: writing them comes with a stage's start in the play's own log.
 */
export function playFiles(f: Factory, ref: PlayRef): string[] {
  return [...tree(playDir(f, ref), (name) => name === "context"), ...clientFiles(f, ref.client), ...recordFolders(f, ref.client)];
}

/**
 * Where a change to a play's row on the board shows: its folder ("", whose time moves when a file in it is replaced, as
 * the engine writes state.json) and its log, which is appended to. Two looks a play, as a factory can have hundreds.
 */
const ROW_FILES = ["", "events.jsonl"];

/** Each play's `files`, for every play or one client's, and the folders that say which plays there are. */
export function playsFiles(f: Factory, client?: string, files: readonly string[] = ROW_FILES): string[] {
  const root = join(f.root, "plays");
  const clients = client === undefined ? entries(root).map((e) => e.name) : [client];
  return [root, ...clients.flatMap((c) => [join(root, c), ...entries(join(root, c)).flatMap((e) => files.map((file) => join(root, c, e.name, file)))])];
}

/**
 * What the board shows: its rows (what a play spent is in its client's ledger), all of the play in the detail panel, and
 * with `client` that client's panel.
 */
export function boardFiles(f: Factory, client: string | undefined, shown: PlayRef | null): string[] {
  const clients = client === undefined ? entries(join(f.root, "clients")).map((e) => e.name) : [client];
  const panel = shown ? playFiles(f, shown) : client === undefined ? [] : [...clientFiles(f, client), ...recordFolders(f, client)];
  return [...playsFiles(f, client), ...clients.map((c) => join(clientDir(f, c), "ledger.jsonl")), ...panel];
}
