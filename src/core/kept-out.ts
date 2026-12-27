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

/** The files of a play folder that git would take, by their path from it. A link isn't followed. */
const filesIn = (dir: string, at = ""): string[] => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((x) => {
  const path = at ? `${at}/${x.name}` : x.name;
  return IGNORED.test(x.isDirectory() ? `${path}/` : path) ? [] : x.isDirectory() ? filesIn(dir, path) : x.isFile() ? [path] : [];
});

/** The line that names exactly this file. Git reads a line at a time, so a line break in a name is any one character. */
const lineFor = (file: string) => `/${file.replace(/[\\*?[\]!# ]/g, "\\$&").replace(/[\r\n]/g, "?")}`;

/** The files that the play's log says gw put on the list. */
const loggedOut = (dir: string): string[] => {
  const log = join(dir, "events.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").flatMap((l) => {
    if (!l.includes(" out of git: ")) return [];
    try {
      return /^Greenware keeps (.+) out of git: /.exec((JSON.parse(l) as { data?: { message?: string } }).data?.message ?? "")?.[1]?.split(", ") ?? [];
    } catch {
      return [];
    }
  });
};

/**
 * The .gitignore as the person's lines, above and below, and gw's between its two marks. A list without its end mark
 * holds only the lines that the play's log says gw wrote: any other may be the person's, so it stays. One that is a
 * link isn't read, as git doesn't either.
 */
function read(dir: string): { above: string[]; kept: string[]; below: string[] } {
  const path = join(dir, IGNORE);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return { above: [], kept: [], below: [] };
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  const from = lines.indexOf(HEAD);
  if (from < 0) return { above: lines, kept: [], below: [] };
  const above = lines.slice(0, from);
  const end = lines.indexOf(END, from);
  if (end > 0) {
    const [ours, others] = [lines.slice(from + 1, end).filter((l) => l.startsWith("/")), lines.slice(from + 1, end).filter((l) => l && !l.startsWith("/"))];
    return { above, kept: ours, below: [...others, ...lines.slice(end + 1)] };
  }
  const wrote = new Set(loggedOut(dir).map(lineFor));
  let to = from + 1;
  while (lines[to]?.startsWith("/")) to++;
  const block = lines.slice(from + 1, to);
  return { above, kept: block.filter((l) => wrote.has(l)), below: [...block.filter((l) => !wrote.has(l)), ...lines.slice(to)] };
}

/**
 * The files of this play that stay out of git, by their path from the play folder. Whatever commits a play's files
 * leaves these out, also when it doesn't go by .gitignore.
 */
export function keptOutOfGit(dir: string): string[] {
  const { kept, below } = read(dir);
  const files = kept.length ? filesIn(dir).filter((x) => kept.includes(lineFor(x))) : [];
  // A line the person put below the list can let one in again.
  if (!files.length || !below.some((l) => l.startsWith("!"))) return files;
  const by = decided(dir, files);
  return files.filter((x) => !by.get(x)?.line.startsWith("!"));
}

/** git in the play's folder, without the person's own ignore file, which a teammate's clone doesn't have. Null when it can't answer. */
function git(dir: string, args: string[], input?: string): string | null {
  const { GIT_DIR: _, GIT_WORK_TREE: __, GIT_INDEX_FILE: ___, ...env } = process.env;
  const r = spawnSync("git", ["-c", "core.excludesFile=/dev/null", ...args], { cwd: dir, input, encoding: "utf8", env, timeout: 10_000, maxBuffer: 1 << 26 });
  return !r.error && (r.status === 0 || (r.status === 1 && args[0] === "check-ignore")) ? r.stdout : null;
}

/** For each path, the .gitignore whose line decides, and that line; null when none does, or there is no git to ask. */
function decided(dir: string, paths: readonly string[]): Map<string, { file: string; line: string } | null> {
  const cells = (git(dir, ["check-ignore", "-v", "-n", "--no-index", "-z", "--stdin"], `${paths.join("\0")}\0`) ?? "").split("\0");
  return new Map(paths.map((x, i) => [x, cells[4 * i] && cells[4 * i + 3] === x ? { file: cells[4 * i]!, line: cells[4 * i + 2]! } : null] as const));
}

/** Which of these files git has already: no ignore line takes those out. */
export const inGit = (dir: string, files: readonly string[]): string[] => (files.length ? (git(dir, ["ls-files", "-z", "--", ...files.map((x) => `:(literal)${x}`)]) ?? "").split("\0").filter(Boolean) : []);

/**
 * Which of these files git leaves out anyway, for another reason than the play folder's own .gitignore: the factory's
 * says so, and a line here would neither be needed nor, once deleted, let the file in. One that git has already isn't
 * among them. None when there is no git to ask, or no way to tell: a line too many does no harm.
 */
export function outAnyway(dir: string, files: readonly string[]): Set<string> {
  if (!files.length) return new Set();
  const prefix = git(dir, ["rev-parse", "--show-prefix"])?.replace(/\n$/, "");
  if (!prefix) return new Set();
  const { above, kept, below } = read(dir);
  const mine = `${prefix}${IGNORE}`;
  const here = decided(dir, files);
  // A line of gw's hides what the others say. A folder beside this one, that doesn't exist, has the others alone.
  const beside = (x: string) => `../${basename(dir)}.none/${x}`;
  const hidden = files.filter((x) => here.get(x)?.file === mine && kept.includes(lineFor(x)) && ![...above, ...below].some((l) => l.startsWith("!")));
  const there = hidden.length ? decided(dir, hidden.map(beside)) : null;
  const had = new Set(inGit(dir, files));
  return new Set(files.filter((x) => {
    const by = hidden.includes(x) ? there!.get(beside(x)) : here.get(x);
    return !!by && by.file !== mine && !by.line.startsWith("!") && !had.has(x);
  }));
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
  const part = (lines: string[]) => { const text = lines.join("\n").replace(/\s+$/, ""); return text ? `${text}\n` : ""; };
  writeAtomic(join(dir, IGNORE), `${part(now.above)}${kept.length ? `${HEAD}\n${kept.join("\n")}\n${END}\n` : ""}${part(now.below)}`);
}

/** Take these files off the list, whoever wrote them last. */
export const takeOff = (dir: string, files: readonly string[]): void => keepOutOfGit(dir, { stamps: new Map(), kept: read(dir).kept }, files, []);
