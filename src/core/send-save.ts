/**
 * Sending a saved play to GitHub (ORCHID-753). It starts from what record-git.ts kept on this computer, never from the
 * play's folder, so a stage may be running meanwhile.
 *
 * - One commit, and its only parents are commits GitHub has already: the play's branch there, or its main branch. No
 *   other commit of this computer is ever part of what is sent, whatever the folder's own history holds.
 * - A save never undoes something changed on GitHub. A file that differs there from what gw last put there is left as it
 *   is, left out of the save, and named.
 * - Nothing is sent unless GitHub says, each time, that the repository is private and still the one this computer's
 *   person chose. A push is never forced, and gw merges nothing.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { audiencesPage, loadRecipes, readRecipesFile, RECIPES_FILE, recipesPath } from "./audience-recipes.ts";
import { BUN_RUN_FLAGS, type Factory, PACKAGE_ROOT, stateDir } from "./factory.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { acquireLease, type Lease, newRunId } from "./lease.ts";
import { type PlayRef, playDirs, refString } from "./play.ts";
import { hidePrivate } from "./private-data.ts";
import { printable } from "./printable.ts";
import { oneLine } from "./reasons.ts";
import { blobs, check, commitTree, partOf, type PullRequest, readKept, readSent, type SavedFile, saveSettings, type Sent, sentPath, sharedFiles, sendLock } from "./record-git.ts";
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

/** The main branch, and one other when it is there, as GitHub has them now, with everything they hold. */
export function fetchFrom(git: FactoryGit, to: Remote, branch?: string): { base: string | null; tip: string | null } {
  const heads = git.remote(["ls-remote", "--heads", "--", to.url]);
  if (!heads.ok) throw githubProblem(heads, "git couldn't read the repository", to.repository);
  const at = (name: string) => heads.out.split("\n").map((l) => l.split("\t")).find(([, r]) => r === `refs/heads/${name}`)?.[0] ?? null;
  const base = at(to.defaultBranch);
  const tip = branch ? at(branch) : null;
  const want = [base && `refs/heads/${to.defaultBranch}`, tip && `refs/heads/${branch}`].filter((x): x is string => Boolean(x));
  if (want.length) {
    const got = git.remote(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", to.url, ...want]);
    if (!got.ok) throw githubProblem(got, "git couldn't read the repository", to.repository);
  }
  for (const id of [base, tip]) if (id && !git.ref(id)) throw new SaveProblem("the repository changed while gw was reading it");
  return { base, tip };
}

/** Sends one commit to its branch. Never forced: git and GitHub refuse one that would drop a commit. */
export function push(git: FactoryGit, to: Remote, commit: string, branch: string): void {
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
}

const shownPull = (p: Pull): PullRequest => ({ number: p.number, url: p.html_url, state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed" });

/** The branch's pull request: the open one, else the newest. */
function findPull(git: FactoryGit, to: Remote, branch: string): Pull | null {
  const { value, ran } = ghApi<Pull[]>((a, o) => git.gh(a, o), to.host, `repos/${to.owner}/${to.name}/pulls?state=all&per_page=20&head=${encodeURIComponent(`${to.owner}:${branch}`)}`);
  if (!Array.isArray(value)) throw githubProblem(ran, "GitHub didn't list the pull requests", to.repository);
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

/** A shared file and its page, with other plays' part as it was and this play's as given. */
export function mergeShared(f: Factory, client: string, file: string, page: string, others: readonly string[], own: readonly string[]): SavedFile[] {
  const dir = `clients/${client}`;
  if (file !== RECIPES_FILE) {
    const all = `${[...others, ...own].join("\n")}\n`;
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
  /** What gw put there last, and the commits it made for it. */
  wrote: Record<string, string>;
  made: readonly string[];
  /** The person asked for this one: a play someone removed from GitHub whole is put there again. */
  asked?: boolean;
}

export interface Delivered {
  /** Null when GitHub's main branch, or the play's branch, has all of it already. */
  commit: string | null;
  onMain: boolean;
  left: string[];
  wrote: Record<string, string>;
}

/** Commits a parcel on top of what GitHub has and pushes it. The caller has asked GitHub whether the repository is private. */
export function deliver(f: Factory, git: FactoryGit, to: Remote, p: Parcel): Delivered {
  const { base, tip } = fetchFrom(git, to, p.branch);
  if (!base) throw new SaveProblem(`${to.repository} has no ${to.defaultBranch} branch yet`, `gw save --to github --repo ${to.owner}/${to.name}`);
  const met = tip ? git.own(["merge-base", base, tip]).out.trim() || null : base;
  const [onBase, onTip, before] = [treeAt(git, base), treeAt(git, tip), treeAt(git, met)];
  /** What GitHub has now: the branch's, unless the main branch changed it since the two parted. */
  const now = (path: string) => (!tip || onBase.get(path) !== before.get(path) ? onBase.get(path) : onTip.get(path));

  // Where the commit starts. With other people's commits on the branch it goes on top of theirs.
  let [start, parents] = [base, [base]];
  if (tip && !git.isAncestor(tip, base)) {
    const theirs = git.must("read the branch's history", ["rev-list", tip, "--not", base]).trim().split("\n").filter((id) => !p.made.includes(id));
    if (git.isAncestor(base, tip) || theirs.length) [start, parents] = [tip, [tip]];
    else parents = [tip, base];
  }
  const from = start === tip ? onTip : onBase;

  const wrote = { ...p.wrote };
  const left: string[] = [];
  const put = new Map<string, string | null>();
  const pages = new Set(p.shared ? sharedFiles().map(([, page]) => `clients/${p.shared!.client}/${page}`) : []);
  const paths = [...new Set([...p.files.keys(), ...Object.keys(p.wrote).filter((x) => !x.startsWith(PART) && !pages.has(x))])];
  const known = paths.filter((x) => p.wrote[x] !== undefined);
  const gone = known.length > 0 && known.every((x) => now(x) === undefined);
  if (gone && !p.asked) throw new SaveProblem(`someone removed ${p.branch.replace(/^greenware\//, "")} from ${to.repository}, and gw doesn't put back what a person took away`);
  for (const path of paths) {
    const want = p.files.get(path);
    const there = now(path);
    const last = gone ? undefined : p.wrote[path];
    if (there === want || there === last) {
      put.set(path, want ?? null);
      if (want === undefined) delete wrote[path];
      else wrote[path] = want;
    } else {
      put.set(path, there ?? null);
      left.push(path);
    }
  }
  if (p.shared) for (const x of sharedChanges(f, git, p.shared, { base: onBase, tip: tip ? onTip : null, before, from }, gone ? {} : p.wrote)) {
    if ("left" in x) left.push(x.left);
    else {
      const files = check(f, x.files);
      blobs(git, files).forEach((id, i) => {
        put.set(files[i]!.path, `100644 ${id}`);
        wrote[files[i]!.path] = `100644 ${id}`;
      });
      Object.assign(wrote, x.wrote);
    }
  }

  const changes = [...put].filter(([path, x]) => (from.get(path) ?? null) !== x);
  // The play's index page links its pull request, so it differs after every merge. Alone it isn't worth another one.
  if (start === base && changes.length === 1 && changes[0]![0].startsWith("index/") && from.has(changes[0]![0])) {
    const [[page]] = changes as [[string, string | null]];
    if (p.wrote[page] === undefined) delete wrote[page];
    else wrote[page] = p.wrote[page];
    changes.length = 0;
  }
  const done = { left: left.sort(), wrote };
  if (!changes.length && (start === base || start === tip)) {
    // The main branch has all of it, or the play's branch does: there is nothing to commit.
    return { commit: null, onMain: start === base, ...done };
  }
  const zero = "0".repeat(base.length);
  git.must("read the branch", ["read-tree", start]);
  git.must("list the files", ["update-index", "-z", "--index-info"], { input: changes.sort(([, a], [, b]) => Number(a !== null) - Number(b !== null)).map(([path, x]) => (x ? `${x}\t${path}\0` : `0 ${zero}\t${path}\0`)).join("") });
  const commit = commitTree(git, git.must("write the files", ["write-tree"]).trim(), parents, p.message);
  // Said once more from the outcome, whatever the lines above decided: this commit is all GitHub doesn't have yet.
  const sending = git.must("list what would be sent", ["rev-list", commit, "--not", base, ...(tip ? [tip] : [])]).trim();
  if (sending !== commit) throw new SaveProblem("the commit stands on others that GitHub doesn't have, so nothing was sent");
  push(git, to, commit, p.branch);
  return { commit, onMain: false, ...done };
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

const fingerprint = (items: readonly string[]): string => (items.length ? sha256([...items].sort()) : "none");

/** What `wrote` says about a play's part of the shared files, for a commit that holds them whole. */
export function sharedMarks(git: FactoryGit, tree: Map<string, string>, ref: PlayRef): Record<string, string> {
  return Object.fromEntries(sharedFiles().map(([file]) => [`${PART}clients/${ref.client}/${file}`, fingerprint(partOf(file, textAt(git, tree, `clients/${ref.client}/${file}`), refString(ref)).own)]));
}

type SharedChange = { left: string } | { files: SavedFile[]; wrote: Record<string, string> };

/** This play's part of each shared file, put into what GitHub has of it. A part someone changed there stays as it is. */
function sharedChanges(f: Factory, git: FactoryGit, s: NonNullable<Parcel["shared"]>, at: { base: Map<string, string>; tip: Map<string, string> | null; before: Map<string, string>; from: Map<string, string> }, wrote: Record<string, string>): SharedChange[] {
  return sharedFiles().flatMap(([file, page]): SharedChange[] => {
    const path = `clients/${s.client}/${file}`;
    const mark = `${PART}${path}`;
    const mine = s.parts.get(path) ?? [];
    const last = wrote[mark];
    if (!mine.length && (last ?? "none") === "none") return [];
    const part = (tree: Map<string, string>) => partOf(file, textAt(git, tree, path), s.play).own;
    const there = !at.tip || fingerprint(part(at.base)) !== fingerprint(part(at.before)) ? part(at.base) : part(at.tip);
    const changed = fingerprint(there) !== fingerprint(mine) && fingerprint(there) !== (last ?? "none");
    // Already as someone left it there: nothing to write, and a file they deleted stays deleted.
    if (changed && fingerprint(part(at.from)) === fingerprint(there)) return [{ left: path }];
    const { others } = partOf(file, textAt(git, at.from, path), s.play);
    // gw signs what it writes, so it takes in no recipe that isn't one it signed: an edit made on GitHub stays an edit.
    if (file === RECIPES_FILE && !signedHere(f, s.client, textAt(git, at.from, path), others)) return mine.length ? [{ left: path }] : [];
    const [data, text] = mergeShared(f, s.client, file, page, others, changed ? there : mine);
    // The page is written from the file beside it. One that is neither gw's nor what that file gives was edited there.
    const pageAt = (tree: Map<string, string>) => {
      const id = tree.get(text!.path);
      if (id === undefined || s.pages.has(id) || id === wrote[text!.path]) return true;
      return file !== RECIPES_FILE && textAt(git, tree, text!.path) === answersPage(textAt(git, tree, path) ?? "");
    };
    const edited = !pageAt(at.from) || !(at.base.get(text!.path) === at.before.get(text!.path) || pageAt(at.base));
    return [
      ...(changed ? [{ left: path }] : []),
      ...(edited ? [{ left: text!.path }] : []),
      { files: edited ? [data!] : [data!, text!], wrote: changed ? {} : { [mark]: fingerprint(mine) } },
    ];
  });
}

// ---------------------------------------------------------------- a play

/** What the saved commit of a play holds, as a parcel. */
function parcelOf(f: Factory, git: FactoryGit, ref: PlayRef, kept: NonNullable<ReturnType<typeof readKept>>, sent: Sent | null, asked: boolean): Parcel {
  const files = treeAt(git, kept.commit!);
  const parts = new Map<string, string[]>();
  for (const [file] of sharedFiles()) {
    const path = `clients/${ref.client}/${file}`;
    const text = textAt(git, files, path);
    if (text !== null) parts.set(path, partOf(file, text, refString(ref)).own);
    files.delete(path);
  }
  // Any page another of the client's plays put there is gw's too: the plays share it.
  const pages = new Set(playDirs(f, ref.client).flatMap((other) => sharedFiles().flatMap(([, page]) => readSent(f, other, kept.repository)?.wrote[`clients/${ref.client}/${page}`] ?? [])));
  return { branch: kept.branch, message: kept.message ?? refString(ref), files, shared: { client: ref.client, play: refString(ref), parts, pages }, wrote: sent?.wrote ?? {}, made: sent?.made ?? [], asked };
}

const WAIT_MS = 30_000;

/** Sends what is kept of a play, and what was kept while it was sending. Never throws: what went wrong is on the play's record. */
export function sendSave(f: Factory, ref: PlayRef, o: { asked?: boolean } = {}): void {
  let lock: Lease | null = null;
  for (const until = Date.now() + WAIT_MS; !lock; ) {
    const got = acquireLease(f, sendLock(ref), newRunId());
    if (!("busy" in got)) lock = got;
    else if (Date.now() > until) return; // whoever is sending looks again before it stops
    else Bun.sleepSync(100);
  }
  try {
    for (let kept = readKept(f, ref); kept?.commit && !kept.saving && kept.to === "github"; ) {
      sendOnce(f, ref, kept, o.asked === true);
      const again = readKept(f, ref);
      if (!again || again.commit === kept.commit) return;
      kept = again;
    }
  } finally {
    lock.release();
  }
}

function sendOnce(f: Factory, ref: PlayRef, kept: NonNullable<ReturnType<typeof readKept>>, asked: boolean): void {
  const before = readSent(f, ref, kept.repository);
  const { problem: _, next: __, left: ___, onMain: ____, sending: _____, ...known } = before ?? { wrote: {}, made: [] };
  const sent: Sent = { ...known, play: refString(ref), repository: kept.repository ?? "", at: nowIso(), of: kept.commit! };
  let git: FactoryGit | null = null;
  try {
    const settings = saveSettings(f);
    if (settings.repository !== kept.repository || !settings.chosenHere) throw new SaveProblem(`nobody chose ${kept.repository} on this computer`, "gw save");
    const g = (git = new FactoryGit(f.root));
    const to = readRepository((a, o) => g.gh(a, o), kept.repository!);
    const d = deliver(f, g, to, parcelOf(f, g, ref, kept, before, asked));
    sent.wrote = d.wrote;
    if (d.commit) sent.made = [...sent.made, (sent.pushed = d.commit)];
    if (d.left.length) sent.left = d.left;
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
