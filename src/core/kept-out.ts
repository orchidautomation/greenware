import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writeAtomic } from "./fsutil.ts";

/**
 * Single files of a play that gw keeps out of git (ORCHID-772): what a stage's agent wrote and gw wouldn't commit for
 * the person. They stay where they are and nothing in them changes. The list is a block of lines in the play folder's
 * own .gitignore, so git follows it with no gw around, a clone has it too, and a person takes a file off it by deleting
 * its line.
 */
const HEAD = "# Files gw keeps out of git, because they name the client's sales reps. Delete a file's line to commit it.";
const END = "# End of the files gw keeps out of git. gw changes nothing above or below its list.";
const IGNORE = ".gitignore";

/** Files of a play that a factory's own .gitignore already keeps out (FACTORY_GITIGNORE). */
const IGNORED = /(?:^|\/)(?:\.greenware|\.table-export-[^/]*)\/|^deliverables\/(?:[^/]*\.csv|results\.json)$|^results\.json$|(?:^|\/)\.env(?:\.[^/]*)?$|\.tmp$|^\.gitignore$/;

/** Whether every factory's own .gitignore keeps this file of a play out. */
export const neverInGit = (file: string): boolean => IGNORED.test(file);

/** The files of a play folder that git would take, by their path from it. A link isn't followed. */
const filesIn = (dir: string, at = ""): string[] => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((x) => {
  const path = at ? `${at}/${x.name}` : x.name;
  return IGNORED.test(x.isDirectory() ? `${path}/` : path) ? [] : x.isDirectory() ? filesIn(dir, path) : x.isFile() ? [path] : [];
});

/** The line that names exactly this file. Git reads a line at a time, so a line break in a name is any one character. */
const lineFor = (file: string) => `/${file.replace(/[\\*?[\]!# ]/g, "\\$&").replace(/[\r\n]/g, "?")}`;

/** Each group of files that the play's log says gw put on the list, joined by ", ". */
const loggedOut = (dir: string): string[] => {
  const log = join(dir, "events.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").flatMap((l) => {
    if (!l.includes(" out of git: ")) return [];
    try {
      return /^Greenware keeps (.+) out of git: /.exec((JSON.parse(l) as { data?: { message?: string } }).data?.message ?? "")?.[1] ?? [];
    } catch {
      return [];
    }
  });
};

/**
 * The .gitignore as the person's lines, above and below, and gw's between its two marks. Of those, only the lines that
 * the play's log says gw wrote are gw's: a merge can put one of the person's there, or take the end mark away. One that
 * is a link isn't read, as git doesn't either.
 */
function read(dir: string): { above: string[]; kept: string[]; below: string[] } {
  const path = join(dir, IGNORE);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return { above: [], kept: [], below: [] };
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  const from = lines.indexOf(HEAD);
  if (from < 0) return { above: lines, kept: [], below: [] };
  const above = lines.slice(0, from);
  const end = lines.indexOf(END, from);
  let to = end > 0 ? end : from + 1;
  if (end < 0) while (lines[to]?.startsWith("/")) to++;
  const block = lines.slice(from + 1, to).filter(Boolean);
  // Compared as lines, because a file's name can hold the log's own ", ".
  const between = (line: string) => `,\\ ${line.slice(1)},\\ `;
  const logged = block.length ? loggedOut(dir).map((x) => between(lineFor(x))) : [];
  const ours = (line: string) => line.startsWith("/") && logged.some((x) => x.includes(between(line)));
  return { above, kept: block.filter(ours), below: [...block.filter((l) => !ours(l)), ...lines.slice(end > 0 ? end + 1 : to)] };
}

/**
 * The files of this play that stay out of git, by their path from the play folder. Whatever commits a play's files
 * leaves these out, also when it doesn't go by .gitignore.
 */
export function keptOutOfGit(dir: string, wait = WAIT): string[] {
  const { kept, below } = read(dir);
  const files = kept.length ? filesIn(dir).filter((x) => kept.includes(lineFor(x))) : [];
  // A line the person put below the list can let one in again.
  if (!files.length || !below.some((l) => l.startsWith("!"))) return files;
  const by = decided(dir, files, wait);
  return files.filter((x) => !by.get(x)?.line.startsWith("!"));
}

/** How long to wait for git, in ms: where a stage ends, and on a screen that is drawn again every second. */
const WAIT = 10_000;
export const SCREEN_WAIT = 1_000;
/** The longest this process has waited for a git that never answered. It isn't asked again unless there is more time. */
let silent = 0;

/** git in the play's folder, without the person's own ignore file, which a teammate's clone doesn't have. Null when it can't answer. */
function git(dir: string, wait: number, args: string[], input?: string): string | null {
  if (wait <= silent) return null;
  const { GIT_DIR: _, GIT_WORK_TREE: __, GIT_INDEX_FILE: ___, ...env } = process.env;
  const r = spawnSync("git", ["-c", "core.excludesFile=/dev/null", ...args], { cwd: dir, input, encoding: "utf8", env, timeout: wait, killSignal: "SIGKILL", maxBuffer: 1 << 26 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") silent = wait;
  return !r.error && (r.status === 0 || (r.status === 1 && args[0] === "check-ignore")) ? r.stdout : null;
}

/** For each path, the .gitignore whose line decides, and that line; null when none does, or there is no git to ask. */
function decided(dir: string, paths: readonly string[], wait: number): Map<string, { file: string; line: string } | null> {
  const cells = (git(dir, wait, ["check-ignore", "-v", "-n", "--no-index", "-z", "--stdin"], `${paths.join("\0")}\0`) ?? "").split("\0");
  return new Map(paths.map((x, i) => [x, cells[4 * i] && cells[4 * i + 3] === x ? { file: cells[4 * i]!, line: cells[4 * i + 2]! } : null] as const));
}

/** What git makes of a play's files. */
export interface GitSays {
  /** False when there is no git to ask, or no answer: then the rest is empty. */
  known: boolean;
  /** In the repository already: no ignore line takes those out. */
  had: Set<string>;
  /** Left out for another reason than the play folder's own .gitignore: the factory's says so, and a line here would neither be needed nor, once deleted, let the file in. */
  anyway: Set<string>;
  /** Left out by a line in the play folder's own .gitignore that isn't gw's, and that line. */
  byHand: Map<string, string>;
}

/** Ask git about these files. One that it has already is in `had` alone. */
export function gitSays(dir: string, files: readonly string[], wait = WAIT): GitSays {
  const says: GitSays = { known: false, had: new Set(), anyway: new Set(), byHand: new Map() };
  const prefix = files.length ? git(dir, wait, ["rev-parse", "--show-prefix"])?.replace(/\n$/, "") : null;
  const tracked = prefix ? git(dir, wait, ["ls-files", "-z", "--", ...files.map((x) => `:(literal)${x}`)]) : null;
  if (tracked === null) return says;
  says.known = true;
  says.had = new Set(tracked.split("\0").filter(Boolean));
  const { above, kept, below } = read(dir);
  const mine = `${prefix}${IGNORE}`;
  const here = decided(dir, files, wait);
  // A line of gw's hides what the others say. A folder beside this one, that doesn't exist, has the others alone.
  const beside = (x: string) => `../${basename(dir)}.none/${x}`;
  const isGws = (x: string) => here.get(x)?.file === mine && kept.includes(here.get(x)!.line);
  const hidden = files.filter((x) => isGws(x) && ![...above, ...below].some((l) => l.startsWith("!")));
  const there = hidden.length ? decided(dir, hidden.map(beside), wait) : null;
  for (const x of files) {
    const by = hidden.includes(x) ? there!.get(beside(x)) : here.get(x);
    if (!by || by.line.startsWith("!") || says.had.has(x)) continue;
    if (by.file !== mine) says.anyway.add(x);
    else if (!isGws(x)) says.byHand.set(x, by.line);
  }
  return says;
}

/** What a play folder holds before an agent runs in it: each file's stamp, and the files kept out so far. */
export interface Before {
  stamps: ReadonlyMap<string, string>;
  kept: readonly string[];
}
const stampOf = (path: string): string | null => { const s = lstatSync(path, { throwIfNoEntry: false }); return s ? `${s.mtimeMs}:${s.ctimeMs}:${s.size}` : null; };
export const beforeRun = (dir: string): Before => ({ stamps: new Map(filesIn(dir).map((x) => [x, stampOf(join(dir, x)) ?? ""])), kept: read(dir).kept });

/** The files written since. `from`: when an earlier run that nobody looked at after began, so what it left counts too. */
export const writtenSince = (dir: string, before: Before, from = Infinity): string[] =>
  filesIn(dir).filter((x) => stampOf(join(dir, x)) !== before.stamps.get(x) || lstatSync(join(dir, x)).mtimeMs >= from);

/** Put `out` of the files just written on the list, and take the others of them off it. What was on it before the run stays, whatever the agent did to the list. */
export function keepOutOfGit(dir: string, before: Before, written: readonly string[], out: readonly string[]): void {
  const now = read(dir);
  const free = new Set(written.map(lineFor));
  const kept = [...new Set([...before.kept.filter((x) => !free.has(x)), ...out.map(lineFor)])].sort();
  if (kept.join("\n") === now.kept.join("\n")) return;
  // A new list goes last, because the last line that fits a path decides. One that is there stays where it is.
  const part = (lines: string[]) => { const text = lines.join("\n").replace(/\n+$/, ""); return text ? `${text}\n` : ""; };
  writeAtomic(join(dir, IGNORE), `${part(now.above)}${kept.length ? `${HEAD}\n${kept.join("\n")}\n${END}\n` : ""}${part(now.below)}`);
}

/** Take these files off the list, whoever wrote them last. */
export const takeOff = (dir: string, files: readonly string[]): void => keepOutOfGit(dir, { stamps: new Map(), kept: read(dir).kept }, files, []);

/** Put these files on the list, whoever wrote them. */
export const putOn = (dir: string, files: readonly string[]): void => keepOutOfGit(dir, { stamps: new Map(), kept: read(dir).kept }, [], files);

/** The lines of the list as they are. */
export const listNow = (dir: string): readonly string[] => read(dir).kept;

/** Put these lines of an earlier list back beside the ones that are there. */
export const putBack = (dir: string, lines: readonly string[]): void => keepOutOfGit(dir, { stamps: new Map(), kept: [...read(dir).kept, ...lines] }, [], []);
