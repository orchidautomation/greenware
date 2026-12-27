/**
 * Sending a saved play to GitHub (ORCHID-753). It starts from what record-git.ts kept on this computer, never from the
 * play's folder, so a stage may be running meanwhile.
 *
 * - One commit, and its only parents are commits GitHub has already: the play's branch there, or its main branch. No
 *   other commit of this computer is ever part of what is sent, whatever the folder's own history holds.
 * - A save never undoes something changed on GitHub. A version there that gw never wrote is a person's: that file is
 *   left as it is, left out of the save, and named. gw writes down what it is about to send before it sends it, so a
 *   connection that drops never turns its own files into someone else's.
 * - Nothing is sent unless GitHub says, each time, that the repository is private and still the one this computer's
 *   person chose. A push is never forced, and gw merges nothing.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audiencesPage, loadRecipes, readRecipesFile, RECIPES_FILE, recipesPath } from "./audience-recipes.ts";
import { BUN_RUN_FLAGS, type Factory, PACKAGE_ROOT, stateDir } from "./factory.ts";
import { nowIso, readText, sha256, writeJson } from "./fsutil.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { acquireLease, type Lease, newRunId } from "./lease.ts";
import { lessonsPath } from "./next-time.ts";
import { type PlayRef, playDirs, refString } from "./play.ts";
import { indexPath } from "./play-card.ts";
import { playFileKind } from "./play-files.ts";
import { hidePrivate } from "./private-data.ts";
import { printable } from "./printable.ts";
import { oneLine } from "./reasons.ts";
import { blobs, check, commitTree, type Differs, ignored, type Known, partOf, type PullRequest, readKept, readSent, type SavedFile, saveSettings, type Sent, sentPath, sharedFiles, sendLock } from "./record-git.ts";
import { answersPage } from "./requirements.ts";
import { FactoryGit, ghApi, githubProblem, SaveProblem } from "./safe-git.ts";

// ---------------------------------------------------------------- GitHub

export interface Remote {
  repository: string;
  host: string;
  owner: string;
  name: string;
  url: string;
  defaultBranch: string;
}

/**
 * The repository as GitHub describes it now. Asked before every push: refuses one that isn't private, one whose
 * visibility can't be read, and one GitHub answers for under another name (moved or transferred, so someone else's).
 */
export function readRepository(call: FactoryGit["gh"], repository: string): Remote {
  const [host = "", owner = "", name = ""] = repository.split("/");
  const { value, ran } = ghApi<{ private?: unknown; visibility?: unknown; full_name?: unknown; default_branch?: unknown }>(call, host, `repos/${owner}/${name}`);
  if (!value) throw githubProblem(ran, `GitHub didn't say whether ${repository} is private, so nothing was sent`, repository);
  if (value.private !== true || (value.visibility !== undefined && value.visibility !== "private")) {
    const is = value.private === false || value.visibility === "public" ? "public" : value.visibility === "internal" ? "open to everyone in its organization" : "not known to be private";
    throw new SaveProblem(`${repository} is ${is}, and plays hold client context, so nothing was sent. Make it private, or choose another`, "gw save --to github --repo <owner/name>");
  }
  if (typeof value.full_name !== "string" || value.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
    throw new SaveProblem(`${repository} is now ${printable(String(value.full_name ?? "another repository"))} on GitHub, so nothing was sent. If that is yours, choose it`, "gw save --to github --repo <owner/name>");
  }
  return { repository, host, owner, name, url: `https://${host}/${owner}/${name}.git`, defaultBranch: typeof value.default_branch === "string" && value.default_branch ? value.default_branch : "main" };
}

/** The main branch, and others that are there, as GitHub has them now, with everything they hold. */
export function fetchFrom(git: FactoryGit, to: Remote, branches: readonly string[] = []): { base: string | null; tips: Map<string, string> } {
  const heads = git.remote(["ls-remote", "--heads", "--", to.url]);
  if (!heads.ok) throw githubProblem(heads, "git couldn't read the repository", to.repository);
  const all = new Map(heads.out.split("\n").filter(Boolean).map((l) => l.split("\t") as [string, string]).map(([id, ref]) => [ref.replace(/^refs\/heads\//, ""), id]));
  const base = all.get(to.defaultBranch) ?? null;
  const tips = new Map(branches.flatMap((b) => (all.has(b) && b !== to.defaultBranch ? [[b, all.get(b)!] as const] : [])));
  const want = [...(base ? [to.defaultBranch] : []), ...tips.keys()].map((x) => `refs/heads/${x}`);
  if (want.length) {
    const got = git.remote(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", to.url, ...want]);
    if (!got.ok) throw githubProblem(got, "git couldn't read the repository", to.repository);
  }
  for (const id of [base, ...tips.values()]) if (id && !git.ref(id)) throw new SaveProblem("the repository changed while gw was reading it");
  return { base, tips };
}

/**
 * Sends one commit to its branch. GitHub is asked once more, at the last moment, whether the repository is still private:
 * minutes may have passed. Never forced: git and GitHub refuse a push that would drop a commit.
 */
export function push(git: FactoryGit, to: Remote, commit: string, branch: string): void {
  readRepository((a, o) => git.gh(a, o), to.repository);
  const r = git.remote(["push", "--porcelain", "--no-verify", "--no-follow-tags", "--no-recurse-submodules", "--", to.url, `${commit}:refs/heads/${branch}`], 40_000);
  if (!r.ok) throw githubProblem(r, `GitHub didn't take ${branch}`, to.repository);
}

interface Pull {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  title: string;
  body: string | null;
  head?: { sha?: string };
}

const shownPull = (p: Pull): PullRequest => ({ number: p.number, url: p.html_url, state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed" });

function pullsOf(git: FactoryGit, to: Remote, branch: string): Pull[] {
  const { value, ran } = ghApi<Pull[]>((a, o) => git.gh(a, o), to.host, `repos/${to.owner}/${to.name}/pulls?state=all&per_page=20&head=${encodeURIComponent(`${to.owner}:${branch}`)}`);
  if (!Array.isArray(value)) throw githubProblem(ran, "GitHub didn't list the pull requests", to.repository);
  return value;
}

/** The branch's pull request: the open one, else the newest. */
function findPull(git: FactoryGit, to: Remote, branch: string): Pull | null {
  const value = pullsOf(git, to, branch);
  return value.find((p) => p.state === "open") ?? [...value].sort((a, b) => b.number - a.number)[0] ?? null;
}

/**
 * Opens the branch's draft pull request, or brings the open one up to date. One a person closed stays closed. After one
 * was merged, new work opens another.
 */
export function pullRequest(git: FactoryGit, to: Remote, branch: string, text: { title: string; body: string }): PullRequest {
  const call = (path: string, method: "POST" | "PATCH", body: unknown) => ghApi<Pull>((a, o) => git.gh(a, o), to.host, `repos/${to.owner}/${to.name}/${path}`, { method, body });
  const had = findPull(git, to, branch);
  if (had?.state === "open") {
    // A title is the person's to change; the body is gw's.
    if (had.body?.trim() === text.body.trim()) return shownPull(had);
    const { value, ran } = call(`pulls/${had.number}`, "PATCH", { body: text.body });
    if (!value) throw githubProblem(ran, `GitHub didn't update pull request #${had.number}`, to.repository);
    return shownPull(value);
  }
  if (had && !had.merged_at) return shownPull(had);
  const open = (draft: boolean) => call("pulls", "POST", { title: draft ? text.title : `Draft: ${text.title}`, body: text.body, head: branch, base: to.defaultBranch, draft });
  let made = open(true);
  // GitHub's free plan has no drafts in private repositories.
  if (!made.value && /draft pull requests are not supported/i.test(`${made.ran.out}${made.ran.err}`)) made = open(false);
  if (!made.value) throw githubProblem(made.ran, "GitHub didn't open the pull request", to.repository);
  return shownPull(made.value);
}

// ---------------------------------------------------------------- one commit on top of what GitHub has

/** Each path of a commit as `<mode> <id>`. */
export function treeAt(git: FactoryGit, commit: string | null): Map<string, string> {
  if (!commit) return new Map();
  const list = git.must("list a commit's files", ["ls-tree", "-r", "-z", commit]).split("\0").filter(Boolean);
  return new Map(list.map((l) => {
    const [mode = "", , id = ""] = l.slice(0, l.indexOf("\t")).split(" ");
    return [l.slice(l.indexOf("\t") + 1), `${mode} ${id}`];
  }));
}

const textAt = (git: FactoryGit, tree: Map<string, string>, path: string): string | null => {
  const at = tree.get(path);
  if (!at) return null;
  return /^100/.test(at) ? git.must("read a file", ["cat-file", "blob", at.split(" ")[1]!]) : `\0${at}`;
};

/** Answers by when they were given, because the last one for a key counts: an older one of a computer that is behind isn't put last. */
function inOrder(answers: readonly string[]): readonly string[] {
  const at = answers.map((x) => {
    try {
      return Date.parse(String((JSON.parse(x) as { at?: unknown }).at));
    } catch {
      return NaN;
    }
  });
  return at.some(Number.isNaN) ? answers : answers.map((x, i) => [x, at[i]!] as const).sort((a, b) => a[1] - b[1]).map(([x]) => x);
}

/** A shared file and its page, with other plays' part as it was and this play's as given. */
export function mergeShared(f: Factory, client: string, file: string, page: string, others: readonly string[], own: readonly string[]): SavedFile[] {
  const dir = `clients/${client}`;
  if (file !== RECIPES_FILE) {
    const all = `${inOrder([...others, ...own]).join("\n")}\n`;
    return [{ path: `${dir}/${file}`, bytes: Buffer.from(all) }, { path: `${dir}/${page}`, bytes: Buffer.from(answersPage(all)) }];
  }
  const read = (x: string) => JSON.parse(x) as { key: string };
  const mine = own.map(read);
  const recipes = [...others.map(read).filter((r) => !mine.some((o) => o.key === r.key)), ...mine].sort((a, b) => a.key.localeCompare(b.key));
  return [
    { path: `${dir}/${file}`, bytes: Buffer.from(`${JSON.stringify(signRecord(f.root, { recipes }), null, 2)}\n`) },
    { path: `${dir}/${page}`, bytes: Buffer.from(audiencesPage(f, client, recipes)) },
  ];
}

export interface Parcel {
  branch: string;
  message: string;
  /** The files, each this save's own, as `<mode> <id>`. */
  files: Map<string, string>;
  /** This play's part of the files its client's plays share. */
  shared?: { client: string; play: string; parts: Map<string, string[]>; pages: ReadonlySet<string> };
  known: Known;
  /** Which of some paths are this save's to write and kept out of it by .gitignore: they stay on GitHub as they are. */
  out: (paths: readonly string[]) => ReadonlySet<string>;
  /** The person asked for this one: a play someone removed from GitHub whole is put there again. */
  asked?: boolean;
  /** Files where the person takes this computer's version, each as they were shown it on both sides. */
  over?: Readonly<Record<string, Differs>>;
}

export interface Delivered {
  /** Null when GitHub's main branch, or the play's branch, has all of it already. */
  commit: string | null;
  onMain: boolean;
  left: string[];
  /** For each file left: what GitHub has of it now, and what this computer would put there. */
  differs: Record<string, Differs>;
  /** Shared files where this play's newer recipe took the place of another play's. */
  replaced: string[];
  /** Files whose version on GitHub made way, from a commit this folder's git log says nothing about. */
  unsure: string[];
  /** Files .gitignore keeps out of the save, and GitHub has from before. */
  stillThere: string[];
  /** What GitHub has once this is merged. */
  there: ReadonlyMap<string, string>;
  known: Known;
}

/** The two lines of history a branch and the main branch are, and where they parted. */
interface Sides<T> {
  main: T;
  branch: T;
  parted: T;
}

type Side = "main" | "branch";

/** One file, or one play's part of a file, on both lines. `undefined`: it isn't there. */
interface Lines extends Sides<string | undefined> {
  /** What became of it on a line since the two parted. Costs a look through history, so only asked when needed. */
  since: (side: Side) => Past;
  /** Whether the version on a line is gw's own (`isOurs`). */
  ours: (side: Side) => boolean;
  /** What gw knows as its own of it, oldest first. The one being saved is the last. */
  own: readonly (string | undefined)[];
}

/**
 * Which line has the newest of it. When both changed it: a version the other line had earlier is the older one (a
 * branch that was squash-merged and then went on), a person's change wins over gw's, and of two versions gw wrote the
 * later one wins. A line where somebody went back to an older version did change it. Null when two people changed it,
 * one on each line: only a person can say.
 */
function newest(x: Lines): Side | null {
  if (x.main === x.branch) return "branch";
  const wentBack = (side: Side) => (x[side] === undefined ? x.since(side).had.size > 0 : x.since(side).replaced.has(x[side]));
  if (x.branch === x.parted && !wentBack("branch")) return "main";
  if (x.main === x.parted && !wentBack("main")) return "branch";
  if (x.branch !== undefined && x.since("main").had.has(x.branch) && !wentBack("branch")) return "main";
  if (x.main !== undefined && x.since("branch").had.has(x.main) && !wentBack("main")) return "branch";
  const ours = { main: x.ours("main"), branch: x.ours("branch") };
  if (ours.main && ours.branch) return x.own.lastIndexOf(x.main) >= x.own.lastIndexOf(x.branch) ? "main" : "branch";
  return ours.branch ? "main" : ours.main ? "branch" : null;
}

/** What became of a file in some commits' history: every version it had, and those another took the place of. */
interface Past {
  had: ReadonlySet<string>;
  replaced: ReadonlySet<string>;
}

/** The history of a file as `<mode> <id>`, or of a part of it: `as` gives the part of a version. */
function pastOf(git: FactoryGit, path: string, tips: readonly string[], since: string | null = null, as: (v: string) => string = (v) => v): Past {
  const log = git.must("read a file's history", ["--literal-pathspecs", "-c", "log.showRoot=true", "log", "-m", "--full-history", "--raw", "--no-abbrev", "--no-renames", "--format=", ...tips, ...(since ? ["--not", since] : []), "--", path]);
  const [had, replaced] = [new Set<string>(), new Set<string>()];
  for (const [, was, is, from, to] of log.matchAll(/^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) /gm)) {
    const [a, b] = [[was, from], [is, to]].map(([mode, id]) => (/^0+$/.test(id!) ? null : as(`${mode} ${id}`)));
    for (const v of [a, b]) if (v) had.add(v);
    if (a && a !== b) replaced.add(a);
  }
  return { had, replaced };
}

/** The version of a file at a commit as `<mode> <id>`, or "" where it isn't. */
function versionOf(git: FactoryGit, commit: string, path: string): string {
  const [mode, , id] = git.own(["--literal-pathspecs", "ls-tree", commit, "--", path]).out.split(/[ \t]/);
  return id ? `${mode} ${id}` : "";
}

/** The commit that put a file, or a part of it, there as it is at `at`. Null when it was never there. */
function sourceOf(git: FactoryGit, at: string, path: string, as: (v: string) => string = (v) => v): string | null {
  for (let from = at; ; ) {
    const [commit, ...parents] = git.must("read a file's history", ["--literal-pathspecs", "log", "-1", "--format=%H %P", from, "--", path]).trim().split(" ");
    if (!commit) return null;
    const v = as(versionOf(git, commit, path));
    const same = parents.find((x) => as(versionOf(git, x, path)) === v);
    if (!same) return commit;
    from = same;
  }
}

/**
 * Whether this folder put it on GitHub: the very commit that did was made here and pushed by hand. That a text was here
 * once says nothing, because a colleague may have put the same text back. Nor does having pulled their commit. "before":
 * the folder's log doesn't say (`madeHere`), so what makes way for it is named.
 */
function fromHere(git: FactoryGit, at: string, path: string, as?: (v: string) => string): "here" | "before" | null {
  const commit = sourceOf(git, at, path, as);
  return commit === null ? null : git.madeHere(commit);
}

/** The versions gw knows as its own, for `newest` and `mayReplace`: "" stands for one it took out. */
const ownOf = (known: Known, key: string): (string | undefined)[] => (known.versions[key] ?? []).map((v) => v || undefined);

/** A line of history as one file, or a part of it, sees it. */
interface Line {
  past: (since?: string) => Past;
  /** `fromHere`. */
  here: () => boolean;
}

/**
 * Whether the version a line has is gw's own, so a save may put a newer one in its place: this computer sent it, or
 * pushed it by hand. Not when a person changed it, deleted it, or put back an older one: then GitHub has had a newer
 * version of gw's already, or had moved on from this one.
 */
function isOurs(there: string | undefined, key: string, known: Known, line: Line): boolean {
  const own = ownOf(known, key);
  const at = own.lastIndexOf(there);
  const took = known.wrote[key];
  if (there === undefined) {
    if (own.length && at === own.length - 1) return true;
    // Never there, as far as gw knows: a new file. One gw knows nothing of may still be one a person deleted.
    const was = () => [...line.past().had].filter((v) => v !== PART_NONE);
    if (took === undefined && (at >= 0 || (own.length ? !was().some((v) => own.includes(v)) : !was().length))) return true;
    return line.here();
  }
  // The version GitHub said yes to last. When the answer to a later push never came, only if nothing took its place since.
  if (there === took && (!known.pending || (known.pushed && !line.past(known.pushed).replaced.has(there)))) return true;
  if (at >= 0) {
    const { had, replaced } = line.past();
    if (!replaced.has(there) && !own.slice(at + 1).some((v) => v !== undefined && had.has(v))) return true;
  }
  return line.here();
}

/**
 * Whether what is about to be sent already has every change GitHub's version made to gw's last one there: a person
 * pulled it, or made it here too, and went on from it. Nothing of it is lost then.
 */
function holdsIt(git: FactoryGit, there: string | undefined, want: string | undefined, key: string, known: Known, line: Line): boolean {
  const { had } = line.past();
  const from = ownOf(known, key).reverse().find((v) => v !== undefined && had.has(v));
  // Back to just that text: `isOurs` has judged that.
  if (!there || !want || !from || there === from || ![there, want, from].every((v) => v.startsWith("100"))) return false;
  const texts = [want, from, there].map((v) => git.must("read a file", ["cat-file", "blob", v.split(" ")[1]!]));
  if (texts.some((x) => /[\0\ufffd]/.test(x))) return false; // not text
  const files = texts.map((x, i) => {
    const at = join(git.privateDir, `side-${i}`);
    writeFileSync(at, x);
    return at;
  });
  const merge = (...how: string[]) => git.own(["merge-file", "--stdout", "--quiet", ...how, ...files]);
  const clean = merge();
  if (clean.ok) return clean.out === texts[0];
  // Both added lines at one place. Those there are among those here when putting them together adds nothing.
  const [old, now] = [texts[1]!.split("\n"), texts[2]!.split("\n")];
  let kept = 0;
  for (const l of now) if (l === old[kept]) kept++;
  return kept === old.length && merge("--union").out === texts[0];
}

/** `known`, with `now` as the newest version of each. */
function withVersions(known: Known["versions"], now: Iterable<readonly [string, string | undefined]>): Known["versions"] {
  const out = { ...known };
  for (const [key, v] of now) if (v !== undefined || out[key]) out[key] = [...(out[key] ?? []).filter((x) => x !== (v ?? "")), v ?? ""];
  return out;
}

const PART_NONE = "none";

/**
 * Commits a parcel on top of what GitHub has and pushes it. `keep` writes down, before the push, what is about to be
 * there: GitHub may take it and the answer never arrive.
 */
export function deliver(f: Factory, git: FactoryGit, to: Remote, p: Parcel, keep: (known: Known) => void): Delivered {
  const { base, tips } = fetchFrom(git, to, [p.branch]);
  const tip = tips.get(p.branch) ?? null;
  if (!base) throw new SaveProblem(`${to.repository} has no ${to.defaultBranch} branch yet`, `gw save --to github --repo ${to.owner}/${to.name}`);
  const known: Known = { ...p.known };
  // The answer to the last push never came. It arrived after all when GitHub has that commit, on a branch or, once that
  // was squash-merged and removed, as the last one of its pull request.
  const { pending } = p.known;
  if (pending && (git.ref(pending.commit) && [base, tip].some((x) => x && git.isAncestor(pending.commit, x)) || (!tip && pullsOf(git, to, p.branch).some((x) => x.head?.sha === pending.commit)))) {
    Object.assign(known, { wrote: pending.wrote, versions: pending.versions, pushed: pending.commit });
    delete known.pending;
  }

  if (known.pushed && !git.ref(known.pushed)) delete known.pushed;
  const pushed = known.pushed ? { pushed: known.pushed } : {};

  const parted = tip ? git.own(["merge-base", base, tip]).out.trim() || null : base;
  // A branch the main branch holds already is over: what counts is the main branch.
  const live = tip && !git.isAncestor(tip, base) ? tip : null;
  const trees: Sides<Map<string, string>> = { main: treeAt(git, base), branch: treeAt(git, live ?? base), parted: treeAt(git, live ? parted : base) };
  const on = (path: string): Sides<string | undefined> => ({ main: trees.main.get(path), branch: trees.branch.get(path), parted: trees.parted.get(path) });
  const tipOf = { main: base, branch: live ?? base };
  /** Versions taken for this folder's own only because its log doesn't go back that far. */
  const doubt = new Map<string, (string | undefined)[]>();
  const line = (path: string, side: Side, as?: (v: string) => string): Line => ({ past: (since) => pastOf(git, path, [tipOf[side]], since, as), here: () => {
    const by = fromHere(git, tipOf[side], path, as);
    if (by === "before") doubt.set(path, [...(doubt.get(path) ?? []), on(path)[side]]);
    return by !== null;
  } });
  const lines = (path: string, own: Lines["own"], as?: (v: string) => string): Pick<Lines, "own" | "since"> => {
    const looked: Partial<Record<Side, Past>> = {};
    return { own, since: (side) => (looked[side] ??= line(path, side, as).past(parted ?? undefined)) };
  };

  // The play's own files. The ones its client's plays share are looked at part by part, further down.
  const all = new Set(p.shared ? sharedFiles().flat().map((x) => `clients/${p.shared!.client}/${x}`) : []);
  const isOwn = (x: string) => !x.startsWith(PART) && !all.has(x);
  const paths = [...new Set([...p.files.keys(), ...Object.keys(known.versions).filter(isOwn)])];
  let joins = true;
  const there = new Map(paths.map((path) => {
    const x = on(path);
    const side = newest({ ...x, ...lines(path, [...ownOf(known, path), p.files.get(path)]), ours: (at) => isOurs(x[at], path, known, line(path, at)) });
    if (!side) joins = false;
    return [path, { side: side ?? "branch", v: on(path)[side ?? "branch"] }] as const;
  }));
  const had1 = paths.filter((x) => known.wrote[x] !== undefined);
  const gone = had1.length > 0 && had1.every((x) => there.get(x)!.v === undefined);
  if (gone && !p.asked) throw new SaveProblem(`someone removed ${p.branch.replace(/^greenware\//, "")} from ${to.repository}, and gw doesn't put back what a person took away`);
  const put = new Map<string, string | undefined>();
  const wrote = { ...known.wrote };
  const saved: [string, string | undefined][] = [];
  const replaced: string[] = [];
  const mine = new Map<string, string>(); // what this computer has of each file that is left
  // Kept out of the save is not taken away: whoever pulled that would lose the file on their own computer.
  const out = p.out([...new Set([...paths, ...trees.main.keys(), ...trees.branch.keys(), ...all])]);
  for (const path of paths) {
    const want = p.files.get(path);
    const { side, v } = there.get(path)!;
    if (out.has(path)) {
      put.set(path, v);
      continue;
    }
    const over = p.over?.[path];
    if (gone || v === want || (over?.there === (v ?? "") && over.mine === (want ?? "")) || isOurs(v, path, known, line(path, side)) || holdsIt(git, v, want, path, known, line(path, side))) {
      put.set(path, want);
      saved.push([path, want]);
      if (want === undefined) delete wrote[path];
      else wrote[path] = want;
    } else {
      put.set(path, v);
      mine.set(path, want ?? "");
    }
  }

  // The files every play of the client adds to: only this play's part is its own.
  for (const x of p.shared ? sharedChanges(f, git, p.shared, { out, trees, tipOf, lines, line, gone, over: p.over ?? {} }, known) : []) {
    if (x.clash) joins = false;
    if (x.replaced) replaced.push(x.replaced);
    for (const [path, v] of x.left) mine.set(path, v);
    for (const [path, v] of x.put) put.set(path, v);
    const files = check(f, x.files);
    blobs(git, files).forEach((id, i) => {
      put.set(files[i]!.path, `100644 ${id}`);
      saved.push([files[i]!.path, `100644 ${id}`]);
    });
    if (x.mark) {
      saved.push(x.mark);
      wrote[x.mark[0]] = x.mark[1];
    }
  }

  const left = [...mine.keys()].sort();

  // Everything else on the two lines, joined, so nothing newer on the main branch is taken back.
  const joined = new Map(trees.branch);
  if (live && parted !== base) for (const path of new Set([...trees.main.keys(), ...trees.branch.keys()])) {
    if (put.has(path) || trees.main.get(path) === trees.branch.get(path)) continue;
    const side = newest({ ...on(path), ...lines(path, []), ours: () => false });
    if (!side) joins = false;
    const v = on(path)[side ?? "branch"];
    if (v === undefined) joined.delete(path);
    else joined.set(path, v);
  }
  // Two people changed one file, one on each line: only they can settle it, so the main branch isn't joined in, and
  // GitHub shows them the conflict.
  const start = joins ? joined : new Map(trees.branch);
  const end = new Map(start);
  for (const [path, v] of put) if (v === undefined) end.delete(path);
  else end.set(path, v);
  const unsure = [...doubt].flatMap(([path, was]) => (left.includes(path) || p.over?.[path] || was.every((v) => v === end.get(path)) ? [] : [path])).sort();
  const outcome = { left, replaced, unsure: [] as string[], stillThere: [...out].filter((x) => end.has(x)).sort(), there: end, differs: Object.fromEntries(left.map((x) => [x, { there: end.get(x) ?? "", mine: mine.get(x)! }])) };
  const changed = (from: Map<string, string>) => [...new Set([...from.keys(), ...end.keys()])].filter((x) => from.get(x) !== end.get(x));

  const versions = withVersions(known.versions, saved);
  const fromMain = changed(trees.main);
  // The play's index page links its pull request, so it differs after every merge. Alone it isn't worth another one.
  const indexOnly = fromMain.length === 1 && fromMain[0]!.startsWith("index/") && trees.main.has(fromMain[0]!);
  const ahead = live !== null && parted === base;
  if (!ahead && (!fromMain.length || indexOnly)) {
    if (indexOnly) {
      if (known.wrote[fromMain[0]!] === undefined) delete wrote[fromMain[0]!];
      else wrote[fromMain[0]!] = known.wrote[fromMain[0]!]!;
    }
    return { commit: null, onMain: true, ...outcome, known: { wrote, versions, ...pushed } };
  }
  const changes = changed(trees.branch);
  // The play's branch has all of it: there is nothing to commit.
  if (live && !changes.length) return { commit: null, onMain: false, ...outcome, known: { wrote, versions, ...pushed } };

  const zero = "0".repeat(base.length);
  git.must("read the branch", ["read-tree", live ?? base]);
  git.must("list the files", ["update-index", "-z", "--index-info"], { input: changes.sort((a, b) => Number(end.has(a)) - Number(end.has(b))).map((x) => (end.has(x) ? `${end.get(x)}\t${x}\0` : `0 ${zero}\t${x}\0`)).join("") });
  const parents = !live ? [base] : parted !== base && joins ? [live, base] : [live];
  const commit = commitTree(git, git.must("write the files", ["write-tree"]).trim(), parents, p.message);
  // Said once more from the outcome, whatever the lines above decided: this commit is all GitHub doesn't have yet.
  const sending = git.must("list what would be sent", ["rev-list", commit, "--not", base, ...(tip ? [tip] : [])]).trim();
  if (sending !== commit) throw new SaveProblem("the commit stands on others that GitHub doesn't have, so nothing was sent");
  keep({ wrote: known.wrote, versions: known.versions, ...pushed, pending: { commit, wrote, versions } });
  push(git, to, commit, p.branch);
  return { commit, onMain: false, ...outcome, unsure, known: { wrote, versions, pushed: commit } };
}

/** In `wrote`, before a shared file's path: what follows is a fingerprint of this play's part, not a version of the file. */
const PART = "part of ";

/** Whether every recipe in a file is one this factory signed: the file verifies, or each is in this computer's own that does. */
export function signedHere(f: Factory, client: string, text: string | null, others: readonly string[]): boolean {
  if (text === null) return true;
  try {
    if (verifyRecord(f.root, JSON.parse(text) as Record<string, unknown>)) return true;
  } catch {
    return false;
  }
  if (!others.length) return true;
  const path = recipesPath(f, client);
  if (loadRecipes(f, client).problem) return false;
  const here = readRecipesFile(path).recipes;
  return others.every((x) => here.some((r) => Bun.deepEquals(r, JSON.parse(x))));
}

const recipesOf = (text: string | null): { key: string; play?: unknown }[] => partOf(RECIPES_FILE, text, "").others.map((x) => JSON.parse(x) as { key: string; play?: unknown });

/** The last version of the recipes file on a line that gw signed, or null. */
function lastSigned(f: Factory, git: FactoryGit, path: string, at: string): string | null {
  for (const commit of git.must("read a file's history", ["--literal-pathspecs", "log", "-100", "--format=%H", at, "--", path]).split("\n").filter(Boolean)) {
    const text = textAt(git, new Map([[path, versionOf(git, commit, path)]]), path);
    try {
      if (text !== null && verifyRecord(f.root, JSON.parse(text) as Record<string, unknown>)) return text;
    } catch {
      // not JSON, so not signed
    }
  }
  return null;
}

/**
 * Other plays' recipes of a file somebody edited on GitHub, each as gw signed it last: there, or on this computer. One
 * nobody ever signed isn't among them. When what is there can't be read at all, they are all taken from the last
 * signed version.
 */
function recipesKept(f: Factory, git: FactoryGit, s: { client: string; play: string }, path: string, at: string, others: readonly string[]): string[] {
  const there = recipesOf(lastSigned(f, git, path, at)).filter((r) => r.play !== s.play);
  const here = loadRecipes(f, s.client).problem ? [] : readRecipesFile(recipesPath(f, s.client)).recipes.filter((r) => r.play !== s.play);
  if (!recipesReadable(textAt(git, new Map([[path, versionOf(git, at, path)]]), path))) return there.map((r) => JSON.stringify(r));
  return others.flatMap((x) => {
    const { key } = JSON.parse(x) as { key?: unknown };
    const r = there.find((y) => y.key === key) ?? here.find((y) => y.key === key);
    return r ? [JSON.stringify(r)] : [];
  });
}

function recipesReadable(text: string | null): boolean {
  try {
    return Array.isArray((JSON.parse(text ?? "") as { recipes?: unknown } | null)?.recipes);
  } catch {
    return false;
  }
}

/** Whether these are a play's recipes as gw recorded them here. gw signs what it sends, so it sends none a person edited. */
export function recordedHere(f: Factory, s: { client: string; play: string }, mine: readonly string[]): boolean {
  const path = recipesPath(f, s.client);
  if (readRecipesFile(path, f.root).problem) return false;
  const { own } = partOf(RECIPES_FILE, readText(path), s.play);
  return mine.every((x) => own.includes(x));
}

/** Whether a recipe was surely recorded after another. Two computers' clocks say so, so not when either is ahead of now. */
function recordedLater(a: string, b: string): boolean {
  const [x, y] = [a, b].map((r) => Date.parse(String((JSON.parse(r) as { at?: unknown }).at)));
  return x! > y! && x! <= Date.now();
}

const fingerprint = (items: readonly string[]): string => (items.length ? sha256([...items].sort()) : PART_NONE);
const markOf = (client: string, file: string) => `${PART}clients/${client}/${file}`;

/** What `wrote` says about a play's part of the shared files, for a commit that holds them whole. */
export function sharedMarks(git: FactoryGit, tree: Map<string, string>, ref: PlayRef): Record<string, string> {
  return Object.fromEntries(sharedFiles().map(([file]) => [markOf(ref.client, file), fingerprint(partOf(file, textAt(git, tree, `clients/${ref.client}/${file}`), refString(ref)).own)]));
}

interface SharedChange {
  /** Files left as they are on GitHub, each with this computer's version. */
  left: [string, string][];
  /** Files as one of the two lines has them. */
  put: [string, string | undefined][];
  /** Files written anew. */
  files: SavedFile[];
  mark?: [string, string];
  replaced?: string;
  /** Two people changed it, one on each line. */
  clash?: boolean;
}

interface Github {
  out: ReadonlySet<string>;
  trees: Sides<Map<string, string>>;
  tipOf: Record<Side, string>;
  lines: (path: string, own: Lines["own"], as?: (v: string) => string) => Pick<Lines, "own" | "since">;
  line: (path: string, side: Side, as?: (v: string) => string) => Line;
  gone: boolean;
  over: Readonly<Record<string, Differs>>;
}

/** This play's part of each shared file, put into what GitHub has of it. A part someone changed there stays as it is. */
function sharedChanges(f: Factory, git: FactoryGit, s: NonNullable<Parcel["shared"]>, on: Github, known: Known): SharedChange[] {
  return sharedFiles().flatMap(([file, page]): SharedChange[] => {
    const [path, pagePath] = [`clients/${s.client}/${file}`, `clients/${s.client}/${page}`];
    if (on.out.has(path)) return [];
    const mark = markOf(s.client, file);
    const mine = s.parts.get(path) ?? [];
    if (!mine.length && ownOf(known, mark).every((v) => v === PART_NONE)) return [];
    if (file === RECIPES_FILE && !recordedHere(f, s, mine)) return [];
    const { trees } = on;
    const split = (tree: Map<string, string>) => partOf(file, textAt(git, tree, path), s.play);
    const at = { main: split(trees.main), branch: split(trees.branch), parted: split(trees.parted) };
    const texts = new Map<string, ReturnType<typeof partOf>>();
    const versionAt = (v: string) => {
      if (!texts.has(v)) texts.set(v, partOf(file, v && git.must("read a file", ["cat-file", "blob", v.split(" ")[1]!]), s.play));
      return texts.get(v)!;
    };
    const as = (which: "own" | "others") => (v: string) => fingerprint(versionAt(v)[which]);
    /** The person was shown just this and takes this computer's version. */
    const agreed = (which: "own" | "others", items: readonly string[]) => on.over[path] !== undefined && as(which)(on.over[path].there) === fingerprint(items);
    // "None" is a version like any other here: nothing of this play's is in the file.
    const none = (v: string) => (v === PART_NONE ? undefined : v);
    const parts: Known = { ...known, wrote: known.wrote[mark] && known.wrote[mark] !== PART_NONE ? { [mark]: known.wrote[mark]! } : {}, versions: { [mark]: (known.versions[mark] ?? []).map((v) => (v === PART_NONE ? "" : v)) } };
    // A recipe has one play: the last that recorded it. Another play's save took it from this one, and no person did.
    const keyOf = (x: string) => (JSON.parse(x) as { key?: unknown }).key;
    const takenOver = (x: Side) => {
      if (file !== RECIPES_FILE) return false;
      const theirs = new Set(at[x].others.map(keyOf));
      return [...on.line(path, x).past().had].some((v) => {
        const { own } = versionAt(v);
        const kept = own.filter((y) => !theirs.has(keyOf(y)));
        return kept.length < own.length && fingerprint(kept) === fingerprint(at[x].own) && known.versions[mark]?.includes(fingerprint(own));
      });
    };
    const ours = (x: Side) => isOurs(none(fingerprint(at[x].own)), mark, parts, on.line(path, x, as("own"))) || takenOver(x);
    /** One half of the file on both lines: this play's part, or everyone else's. */
    const half = (which: "own" | "others", own: Lines["own"]): Lines => ({
      main: fingerprint(at.main[which]), branch: fingerprint(at.branch[which]), parted: fingerprint(at.parted[which]),
      ...on.lines(path, own, as(which)), ours: which === "own" ? ours : () => false,
    });
    const want = fingerprint(mine);
    const ownSide = newest(half("own", [...ownOf(known, mark), want]));
    const othersSide = newest(half("others", []));
    const clash = !ownSide || !othersSide;
    const there = at[ownSide ?? "branch"].own;
    const { others } = at[othersSide ?? "branch"];
    // What this computer would put there. No recipe among it that this factory didn't sign.
    const side = othersSide ?? "branch";
    const signed = file !== RECIPES_FILE || signedHere(f, s.client, textAt(git, trees[side], path), others);
    const rest = signed ? others : recipesKept(f, git, s, path, on.tipOf[side], others);
    const shown = (which: 0 | 1) => `100644 ${blobs(git, [mergeShared(f, s.client, file, page, rest, mine)[which]!])[0]}`;
    const taken = file === RECIPES_FILE ? mine.filter((x) => rest.some((y) => keyOf(y) === keyOf(x))) : [];
    const isNewer = taken.every((x) => rest.every((y) => keyOf(y) !== keyOf(x) || recordedLater(x, y)));
    const yes = agreed("own", there) && agreed("others", others) && on.over[path]!.mine === shown(0);
    const mayWrite = yes || (isNewer && (on.gone || fingerprint(there) === want || ours(ownSide ?? "branch")));
    const own = mayWrite ? mine : there;
    const marked: Pick<SharedChange, "mark" | "replaced"> = mayWrite ? { mark: [mark, want], ...(taken.length && !yes ? { replaced: path } : {}) } : {};
    const left: SharedChange["left"] = mayWrite ? [] : [[path, shown(0)]];

    // The page is written from the file beside it. One that is neither gw's nor what that file gives was edited there.
    const edited = (x: Side) => {
      const id = trees[x].get(pagePath);
      const over = on.over[pagePath];
      if (id === undefined || (over?.there === id && over.mine === shown(1)) || s.pages.has(id) || known.versions[pagePath]?.includes(id)) return false;
      const [beside, is] = [textAt(git, trees[x], path), textAt(git, trees[x], pagePath)];
      if (file !== RECIPES_FILE) return is !== answersPage(beside ?? "") && !on.line(pagePath, x).here();
      // A person's edit of the file doesn't change the page: it is still what the last signed file gives.
      return ![beside, ...(signed ? [] : [lastSigned(f, git, path, on.tipOf[x])])].some((y) => is === audiencesPage(f, s.client, recipesOf(y))) && !on.line(pagePath, x).here();
    };
    const by = (["branch", "main"] as const).find((x) => (x === "main" || trees.branch.get(pagePath) !== trees.parted.get(pagePath)) && edited(x));

    // gw signs what it writes, so it takes in no recipe that isn't one it signed: an edit made on GitHub stays an edit.
    if (!signed && !yes) return [{ left: mine.length ? [[path, shown(0)], ...(by ? [[pagePath, shown(1)] as [string, string]] : [])] : [], put: [[path, trees[side].get(path)], [pagePath, trees[side].get(pagePath)]], files: [], clash }];
    // A file that holds just this on one of the lines stays as it is written there.
    const same = signed && (["branch", "main"] as const).find((x) => fingerprint(at[x].own) === fingerprint(own) && fingerprint(at[x].others) === fingerprint(others));
    if (same) return [{ left, put: [[path, trees[same].get(path)], [pagePath, trees[same].get(pagePath)]], files: [], clash, ...marked }];
    const [data, text] = mergeShared(f, s.client, file, page, rest, own);
    return [{ left: by ? [...left, [pagePath, shown(1)]] : left, put: by ? [[pagePath, trees[by].get(pagePath)]] : [], files: by ? [data!] : [data!, text!], clash, ...marked }];
  });
}

/** What GitHub has on its main branch and on a play's (the same when it has none, or main holds it), and what this computer has. */
export interface Seen {
  main: { at: string; tree: Map<string, string> };
  branch: { at: string; tree: Map<string, string> };
  /** Where the two parted. */
  parted: Map<string, string>;
  /** The commit the folder is checked out at, and whether GitHub's main branch holds it. */
  here: Map<string, string>;
  behind: boolean;
  /** The first commit, when this computer sent it and never heard back. Empty otherwise. */
  sent: Map<string, string>;
  /**
   * Whether a version that isn't what is here may be taken for this folder's own, when its git log doesn't go back far
   * enough to say (`madeHere`): only when the person was told so before their yes.
   */
  told: (path: string) => boolean;
}

/** `fromHere`, with `told` for what the log can't say. A side where nothing changed since the two parted isn't what a save replaces when the other did. */
const isKnownHere = (git: FactoryGit, seen: Seen, side: Side, path: string, as?: (v: string) => string): boolean => {
  const by = fromHere(git, seen[side].at, path, as);
  const [v, other, parted] = [seen[side].tree, seen[side === "main" ? "branch" : "main"].tree, seen.parted].map((x) => (as ? as(x.get(path) ?? "") : x.get(path)));
  return by === "here" || (by === "before" && (v !== parted || other === v) && seen.told(path));
};

/**
 * What GitHub has of some files that gw may take as its own when a person chooses that repository: a version that is
 * also in the folder, that was made here and pushed by hand, or that is in the first commit gw sent. One that a person
 * deleted there since stays deleted.
 */
export function recognize(git: FactoryGit, seen: Seen, mine: Map<string, string>, isOwn: (path: string) => boolean, had: Known = { wrote: {}, versions: {} }): Known {
  const { main, branch, here, behind, sent } = seen;
  const known: Known = { ...had, wrote: { ...had.wrote }, versions: { ...had.versions } };
  const own = (path: string, v: string) => {
    known.versions = withVersions(known.versions, [[path, v]]);
    known.wrote[path] = v;
  };
  for (const side of ["main", "branch"] as const) for (const [path, v] of seen[side].tree) {
    if (!isOwn(path) || known.versions[path]?.includes(v)) continue;
    if ([mine, sent].some((x) => x.get(path) === v) || isKnownHere(git, seen, side, path)) own(path, v);
  }
  // Taken out there, and here again: the next save puts it back.
  for (const path of mine.keys()) if (isOwn(path) && known.versions[path]?.at(-1) !== "" && !main.tree.has(path) && [undefined, seen.parted.get(path)].includes(branch.tree.get(path))) isKnownHere(git, seen, "main", path);
  for (const was of [...(behind ? [here] : []), sent]) for (const [path, v] of was) if (isOwn(path) && !main.tree.has(path) && !known.wrote[path]) own(path, v);
  return known;
}

/** Whether a path is one of a play's own files that a save writes. */
const ownPath = (ref: PlayRef) => (p: string): boolean => {
  const dir = `plays/${refString(ref)}/`;
  return (p.startsWith(dir) && playFileKind(p.slice(dir.length)) === "saved") || p === indexPath(ref) || p === lessonsPath(ref);
};

/** `recognize` for a play: its files, and its part of the files its client's plays share. */
export function recognizePlay(git: FactoryGit, ref: PlayRef, seen: Seen, mine: Map<string, string>, parts: Map<string, string[]>, had?: Known): Known {
  const play = refString(ref);
  const known = recognize(git, seen, mine, ownPath(ref), had);
  for (const [file, page] of sharedFiles()) {
    const [path, pagePath, mark] = [`clients/${ref.client}/${file}`, `clients/${ref.client}/${page}`, markOf(ref.client, file)];
    const part = (tree: Map<string, string>) => fingerprint(partOf(file, textAt(git, tree, path), play).own);
    const as = (v: string) => part(new Map([[path, v]]));
    const ours = [fingerprint(parts.get(path) ?? []), part(seen.sent)];
    for (const side of ["main", "branch"] as const) {
      const { tree } = seen[side];
      const v = part(tree);
      if (v !== PART_NONE && !known.versions[mark]?.includes(v) && (ours.includes(v) || isKnownHere(git, seen, side, path, as))) {
        known.versions = withVersions(known.versions, [[mark, v]]);
        known.wrote[mark] = v;
      }
      const id = tree.get(pagePath);
      if (id && ([mine, seen.sent].some((x) => x.get(pagePath) === id) || isKnownHere(git, seen, side, pagePath))) known.versions = withVersions(known.versions, [[pagePath, id]]);
    }
  }
  return known;
}

export interface Difference {
  file: string;
  lines: string[];
  /** Lines of it that aren't among them. */
  hidden: number;
}

/** Each file that differs as the lines of a diff: `-` as it is on GitHub, `+` as this computer has it. At most `most` of each. */
export function differences(f: Factory, all: Record<string, Differs>, most: number): Difference[] {
  const git = new FactoryGit(f.root);
  try {
    const [nothing] = blobs(git, [{ path: "", bytes: Buffer.alloc(0) }]);
    const id = (v: string) => (v ? v.split(" ")[1]! : nothing!);
    return Object.entries(all).map(([file, { there, mine }]) => {
      const diff = git.must("compare a file", ["diff", "--no-ext-diff", "--no-textconv", "--no-color", id(there), id(mine)]).trimEnd().split("\n");
      const lines = diff.slice(Math.max(0, diff.findIndex((l) => l.startsWith("@@")))).map((l) => printable(l));
      const what = !there ? ["It isn't on GitHub any more."] : !mine ? ["This computer doesn't have it."] : [];
      return { file, lines: [...what, ...lines.slice(0, most)], hidden: Math.max(0, lines.length - most) };
    });
  } finally {
    git.close();
  }
}

// ---------------------------------------------------------------- a play

/** What the saved commit of a play holds, as a parcel. */
function parcelOf(f: Factory, git: FactoryGit, ref: PlayRef, kept: NonNullable<ReturnType<typeof readKept>>, sent: Sent | null, o: Asked): Parcel {
  const files = treeAt(git, kept.commit!);
  const parts = new Map<string, string[]>();
  for (const [file] of sharedFiles()) {
    const path = `clients/${ref.client}/${file}`;
    const text = textAt(git, files, path);
    if (text !== null) parts.set(path, partOf(file, text, refString(ref)).own);
    files.delete(path);
  }
  // Any page another of the client's plays put there is gw's too: the plays share it.
  const pages = new Set(playDirs(f, ref.client).flatMap((other) => sharedFiles().flatMap(([, page]) => readSent(f, other, kept.repository)?.versions[`clients/${ref.client}/${page}`] ?? [])));
  const isOwn = ownPath(ref);
  // As .gitignore was when it was saved, or as it is now.
  const out = (paths: readonly string[]) => {
    const own = paths.filter((x) => isOwn(x) || parts.has(x) || sharedFiles().flat().some((y) => x === `clients/${ref.client}/${y}`));
    const now = ignored(git, own);
    return new Set(own.filter((x) => now.has(x) || kept.out?.includes(x)));
  };
  return { branch: kept.branch, message: kept.message ?? refString(ref), files, out, shared: { client: ref.client, play: refString(ref), parts, pages }, known: sent ?? { wrote: {}, versions: {} }, ...o };
}

const WAIT_MS = 30_000;

/** What a person asked for by name: `Parcel.asked` and `Parcel.over`. */
export type Asked = Pick<Parcel, "asked" | "over">;

/** Sends what is kept of a play, and what was kept while it was sending. Never throws: what went wrong is on the play's record. */
export function sendSave(f: Factory, ref: PlayRef, o: Asked = {}): void {
  let lock: Lease | null = null;
  for (const until = Date.now() + WAIT_MS; !lock; ) {
    const got = acquireLease(f, sendLock(ref), newRunId());
    if (!("busy" in got)) lock = got;
    else if (Date.now() > until) return; // whoever is sending looks again before it stops
    else Bun.sleepSync(100);
  }
  try {
    for (let kept = readKept(f, ref); kept?.commit && !kept.saving && kept.to === "github"; ) {
      sendOnce(f, ref, kept, o);
      const again = readKept(f, ref);
      if (!again || again.commit === kept.commit) return;
      kept = again;
    }
  } finally {
    lock.release();
  }
}

function sendOnce(f: Factory, ref: PlayRef, kept: NonNullable<ReturnType<typeof readKept>>, o: Asked): void {
  const before = readSent(f, ref, kept.repository);
  const { problem: _, next: __, left: ___, differs: _d, replaced: _r, unsure: _u, stillThere: _s, onMain: ____, sending: _____, ...known } = before ?? { wrote: {}, versions: {} };
  const sent: Sent = { ...known, play: refString(ref), repository: kept.repository ?? "", at: nowIso(), of: kept.commit! };
  let git: FactoryGit | null = null;
  try {
    const settings = saveSettings(f);
    if (settings.repository !== kept.repository || !settings.chosenHere) throw new SaveProblem(`nobody chose ${kept.repository} on this computer`, "gw save");
    const g = (git = new FactoryGit(f.root));
    const to = readRepository((a, o) => g.gh(a, o), kept.repository!);
    // Written down before the push: GitHub may take it, and the connection drop before it says so.
    const keep = (k: Known) => {
      delete sent.pending;
      Object.assign(sent, k);
      writeJson(sentPath(f, ref), { ...sent, sending: true } satisfies Sent);
    };
    const d = deliver(f, g, to, parcelOf(f, g, ref, kept, before, o), keep);
    delete sent.pending;
    Object.assign(sent, d.known);
    if (d.left.length) Object.assign(sent, { left: d.left, differs: d.differs });
    if (d.replaced.length) sent.replaced = d.replaced;
    if (d.unsure.length) sent.unsure = d.unsure;
    if (d.stillThere.length) sent.stillThere = d.stillThere;
    // Written before the pull request: what was pushed is known even when that fails.
    writeJson(sentPath(f, ref), { ...sent, sending: true } satisfies Sent);
    if (d.onMain) {
      sent.onMain = true;
      if (sent.pullRequest) sent.pullRequest = { ...sent.pullRequest, state: "merged" };
    } else if (kept.milestone !== "idea") sent.pullRequest = pullRequest(g, to, kept.branch, { title: kept.title!, body: kept.body! });
  } catch (e) {
    const p = e instanceof SaveProblem ? e : null;
    sent.problem = p ? p.message : `something went wrong (${oneLine(hidePrivate((e as Error).message)).slice(0, 200)})`;
    sent.next = p?.next ?? `gw save ${refString(ref)}`;
  } finally {
    git?.close();
  }
  try {
    writeJson(sentPath(f, ref), sent);
  } catch {
    /* the factory folder is gone or full: the play's own record still says it wasn't sent */
  }
}

/** A process of its own sends the play, so whoever approved it goes on at once. It outlives this one, and a closed terminal. */
export function sendLater(f: Factory, ref: PlayRef): void {
  // Bun reads a tsconfig.json where it starts and above, so it starts in gw's own folder, not in the factory's.
  const cwd = stateDir();
  mkdirSync(cwd, { recursive: true });
  const child = spawn(process.execPath, [...BUN_RUN_FLAGS, join(PACKAGE_ROOT, "src", "cli", "send-save.ts"), f.root, ref.client, ref.id], { cwd, detached: true, stdio: "ignore", env: { ...process.env, GW_HOME: f.root, GW_NO_UPDATE_CHECK: "1" } });
  child.on("error", () => {});
  child.unref();
}
