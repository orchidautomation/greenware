/**
 * A play as git has it (ORCHID-753). gw writes texts of its own from a play's files: its page in the index, its pull
 * request, commit messages, what is kept for later plays, ops.md. All of those go to git, so none may repeat what is in
 * a file that .gitignore keeps out of it.
 *
 * `asSaved` is the one way to those files for whatever writes such a text. When something is kept out, it gives a factory
 * folder that doesn't have it: links to the real one, less those files. What isn't there can't be quoted, however deep
 * the code that reads it.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decided } from "../cli/git-asked.ts";
import { type Factory, FACTORY_GITIGNORE } from "./factory.ts";
import { playFileKind } from "./play-files.ts";
import { loadPlay, type PlayRef, refString, savePlay } from "./play.ts";
import { FactoryGit } from "./safe-git.ts";
import { madeFrom, savedCopies } from "./saved-copy.ts";

/** What a text says where it would quote a file that isn't there. */
export const KEPT_OUT = "kept out of git";

export interface Saved {
  /** The factory without the files that are kept out. For reading only. */
  f: Factory;
  /** The play's files that are kept out, from its folder. */
  out: readonly string[];
  /** The files whose text in git isn't the one here, or null for one that stays out (core/saved-copy.ts). */
  copies: ReadonlyMap<string, string | null>;
  /** Whether git doesn't get what a file says: the file itself is kept out, or the other one gw or a stage writes with it. */
  without: (file: string) => boolean;
}

/** Files that say the same, one for people and one for gw. Who keeps one out means what it says. */
const TWINS: readonly (readonly [string, string])[] = [
  ["breakdown.md", "breakdown.json"], ["questions.md", "questions.json"], ["verification.md", "verification.json"],
  ["audit.md", "audit.json"], ["requirements.json", "requirements.mmd"],
];
const twinOf = (file: string) => TWINS.flatMap(([a, b]) => (a === file ? [b] : b === file ? [a] : []));

/** Whether a line of .gitignore's decides this path, and keeps it out. */
export const ignoredBy = (rules: ReturnType<typeof decided>, path: string): boolean => Boolean(rules?.get(path) && !rules.get(path)!.pattern.startsWith("!"));

/** A path, and those whose text it has: git gets it only when it gets them all. The client's answers and recipes and a play's lessons are two files each. */
export function together(path: string): string[] {
  const shared = /^(clients\/[^/]+\/)(answers\.jsonl|answers\.md|audience-recipes\.json|audiences\.md)$/.exec(path);
  if (shared) return [path, shared[1]! + { "answers.jsonl": "answers.md", "answers.md": "answers.jsonl", "audience-recipes.json": "audiences.md", "audiences.md": "audience-recipes.json" }[shared[2]!]!];
  const lessons = /^clients\/([^/]+)\/lessons\/([^/]+)\.md$/.exec(path);
  if (lessons) return [path, `plays/${lessons[1]}/${lessons[2]}/next-time.json`];
  const own = /^(plays\/([^/]+)\/([^/]+)\/)(.+)$/.exec(path);
  if (!own) return [path];
  if (own[4] === "next-time.json") return [path, `clients/${own[2]}/lessons/${own[3]}.md`];
  return [path, ...madeFrom(own[4]!).flatMap((x) => together(own[1]! + x))];
}

/** Which of these paths, from the factory's root, .gitignore keeps out of git. Null when git can't say. */
export function keptOutOf(root: string, paths: readonly string[], gitDir: string): Set<string> | null {
  if (!paths.length) return new Set();
  const rules = decided(root, [...new Set(paths.flatMap(together))], gitDir);
  return rules && new Set(paths.filter((p) => together(p).some((x) => ignoredBy(rules, x))));
}

/** `keptOutOf` for a factory that may not be a repository yet: the rules in its folder count all the same. */
function askGit(root: string, paths: readonly string[]): Set<string> | null {
  try {
    const git = new FactoryGit(root);
    try {
      return keptOutOf(git.root, paths, git.privateDir);
    } finally {
      git.close();
    }
  } catch {
    const home = mkdtempSync(join(tmpdir(), "gw-rules-"));
    try {
      for (const x of ["objects", "refs"]) mkdirSync(join(home, x));
      writeFileSync(join(home, "HEAD"), "ref: refs/heads/none\n");
      writeFileSync(join(home, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
      return keptOutOf(root, paths, home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}

const OWN_LINES = new Set(FACTORY_GITIGNORE.split("\n").map((l) => l.trim()));
const names = (dir: string): string[] => (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir) : []);

/** Whether anyone has said what else stays out of git. Without a line of theirs there is nothing to ask git, and that is nearly always so. */
function hasOwnRules(root: string, ref: PlayRef): boolean {
  const lines = (path: string) => {
    try {
      return readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    } catch {
      return [];
    }
  };
  if (lines(join(root, ".gitignore")).some((l) => !OWN_LINES.has(l))) return true;
  const git = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  if (git && (!git.isDirectory() || lines(join(root, ".git", "info", "exclude")).length)) return true;
  const plays = names(join(root, "plays", ref.client)).map((x) => `plays/${ref.client}/${x}`);
  const inside = names(join(root, "plays", ref.client, ref.id)).map((x) => `plays/${refString(ref)}/${x}`);
  return ["plays", `plays/${ref.client}`, ...plays, ...inside, "clients", `clients/${ref.client}`, `clients/${ref.client}/lessons`].some((dir) => existsSync(join(root, dir, ".gitignore")));
}

/** What gw may read to write about a play: the files of its folder that go to git, what earlier plays taught, and the client's name. */
function readable(root: string, ref: PlayRef): string[] {
  const dir = `plays/${refString(ref)}`;
  const walk = (at: string): string[] => names(join(root, dir, at)).flatMap((x) => {
    const path = at ? `${at}/${x}` : x;
    return lstatSync(join(root, dir, path)).isDirectory() ? walk(path) : playFileKind(path) === "saved" ? [`${dir}/${path}`] : [];
  });
  return [
    ...walk(""),
    ...names(join(root, "plays", ref.client)).map((id) => `plays/${ref.client}/${id}/next-time.json`),
    ...names(join(root, "clients", ref.client, "lessons")).map((x) => `clients/${ref.client}/lessons/${x}`),
    `clients/${ref.client}/client.yaml`,
  ].filter((p) => existsSync(join(root, p)));
}

/** A folder like `from`, of links to what is in it, without the paths in `out`. */
function link(from: string, to: string, out: readonly string[]): void {
  mkdirSync(to);
  for (const x of readdirSync(from)) {
    if (out.includes(x)) continue;
    const inside = out.flatMap((p) => (p.startsWith(`${x}/`) ? [p.slice(x.length + 1)] : []));
    if (inside.length) link(join(from, x), join(to, x), inside);
    else symlinkSync(join(from, x), join(to, x));
  }
}

/** Which of a play's files .gitignore keeps out of git, whether or not they are there yet. All of them where git can't say. */
export function keptOutIn(f: Factory, ref: PlayRef, files: readonly string[]): string[] {
  if (!hasOwnRules(f.root, ref)) return [];
  const path = (x: string) => `plays/${refString(ref)}/${x}`;
  const out = askGit(f.root, files.map(path));
  return files.filter((x) => !out || out.has(path(x)));
}

const views = new WeakMap<Factory, Saved>();

/** Gives `read` the play as git has it, and returns what it makes of that. See the top of this file. */
export function asSaved<T>(f: Factory, ref: PlayRef, read: (play: Saved) => T): T {
  const within = views.get(f);
  if (within) return read(within);
  const all = hasOwnRules(f.root, ref) ? readable(f.root, ref) : [];
  // Where git can't say, no text quotes anything.
  const out = all.length ? askGit(f.root, all) ?? new Set(all) : new Set<string>();
  if (!out.size) return read({ f, out: [], copies: new Map(), without: () => false });

  const dir = `plays/${refString(ref)}/`;
  const own = [...out].flatMap((p) => (p.startsWith(dir) ? [p.slice(dir.length)] : []));
  const without = new Set([...own, ...own.flatMap(twinOf)]);
  const here = all.flatMap((p) => (p.startsWith(dir) ? [p.slice(dir.length)] : []));
  const copies = savedCopies(f, ref, here, own, (x) => without.has(x) || out.has(dir + x));
  const home = mkdtempSync(join(tmpdir(), "gw-saved-"));
  try {
    const g: Factory = { ...f, root: join(home, "factory") };
    const client = `clients/${ref.client}/client.yaml`;
    // gw needs these two to read the play at all: its state has a copy without what anyone wrote, and the client's name is said by `without`.
    const state = [`${dir}state.json`, `${dir}idea.md`].some((p) => out.has(p));
    link(f.root, g.root, [...new Set([...out, ...[...without, ...copies.keys()].map((x) => dir + x), ...(state ? [`${dir}state.json`] : [])])].filter((p) => p !== client));
    for (const [file, text] of copies) if (text !== null) writeFileSync(join(g.root, dir, file), text);
    if (state) {
      const play = loadPlay(copies.has("state.json") ? g : f, ref);
      const { schema, id, client, deliverable, blueprint, stage, status, createdAt, updatedAt } = play;
      const bare = { schema, id, client, deliverable, blueprint, stage, status, createdAt, updatedAt, attempts: [], attemptSeq: 0, clarifyRounds: 0, buildLoops: 0, spend: play.spend, herdr: {} };
      savePlay(g, { ...(without.has("state.json") ? bare : play), idea: KEPT_OUT });
    }
    const view: Saved = { f: g, out: own.sort(), copies, without: (x) => without.has(x) || out.has(x) };
    views.set(g, view);
    return read(view);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The files a text can't quote, as it says so; null when it has them all. */
export const keptOutLine = (v: Saved): string | null => (v.out.length ? `${v.out.map((x) => `\`${x}\``).join(", ")}: what ${v.out.length === 1 ? "it says" : "they say"} isn't repeated here` : null);
