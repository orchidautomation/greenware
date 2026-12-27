import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./fsutil.ts";

/**
 * Single files of a play that gw keeps out of git (ORCHID-772): what a stage's agent wrote and gw wouldn't commit for
 * the person. They stay where they are and nothing in them changes. The list is a block of lines in the play folder's
 * own .gitignore, so git follows it with no gw around, a clone has it too, and a person takes a file off it by deleting
 * its line.
 */
const HEAD = "# Files gw keeps out of git, because they name the client's sales reps. Delete a file's line to commit it.";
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

/** The .gitignore as its own lines and gw's. One that is a link isn't read, as git doesn't either. */
function read(dir: string): { own: string[]; kept: string[] } {
  const path = join(dir, IGNORE);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return { own: [], kept: [] };
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  const from = lines.indexOf(HEAD);
  if (from < 0) return { own: lines, kept: [] };
  let to = from + 1;
  while (lines[to]?.startsWith("/")) to++;
  return { own: [...lines.slice(0, from), ...lines.slice(to)], kept: lines.slice(from + 1, to) };
}

/**
 * The files of this play that stay out of git, by their path from the play folder. Whatever commits a play's files
 * leaves these out, also when it doesn't go by .gitignore.
 */
export function keptOutOfGit(dir: string): string[] {
  const kept = new Set(read(dir).kept);
  return kept.size ? filesIn(dir).filter((x) => kept.has(lineFor(x))) : [];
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
  // Last in the file, because the last line that fits a path decides.
  const own = now.own.join("\n").replace(/\s+$/, "");
  writeAtomic(join(dir, IGNORE), `${own ? `${own}\n` : ""}${kept.length ? `${HEAD}\n${kept.join("\n")}\n` : ""}`);
}
