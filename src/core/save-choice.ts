/**
 * Choosing where plays are saved (ORCHID-753), and what a choice sets up: the factory's repository, its first commit, the
 * private repository on GitHub, and the guide for agents. Also the two things a person asks for by name: bringing the
 * main branch up to date after merging, and sending the factory's own files (client context, blueprints) as a pull request.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { addMissingIgnores, type Factory, FactoryError, missingIgnores } from "./factory.ts";
import { writeFactoryGuide } from "./factory-guide.ts";
import { writeAtomic } from "./fsutil.ts";
import { loadPlay, playDirs, refString } from "./play.ts";
import { writeIndexEntry } from "./play-card.ts";
import { printable, shellArg } from "./printable.ts";
import { BASE_REF, check, commitFiles, fetchFrom, gather, headBranch, onlyGws, type PullRequest, pullRequest, push, readRepository, recordOnMain, rememberRepository, saveSettings, type SaveRecord, saveNow } from "./record-git.ts";
import { FactoryGit, gh, ghApi, NoRepository, said, SaveProblem } from "./safe-git.ts";
import { FactoryConfig } from "./schemas.ts";

type Say = (line: string) => void;

const REPOSITORY = /^(?:https:\/\/|ssh:\/\/git@|git@)?(?:([a-z0-9-]+(?:\.[a-z0-9-]+)+)[/:])?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

/** `owner/name`, or an address of a repository, as `host/owner/name`; null when it isn't one. */
export function parseRepository(typed: string): string | null {
  const m = REPOSITORY.exec(typed.trim());
  return !m || /^\.+$/.test(m[3]!) ? null : `${m[1] ?? "github.com"}/${m[2]}/${m[3]}`;
}

/** The repository `origin` names, as a suggestion only: gw never pushes to a remote because it is there. */
export function originOf(root: string): string | null {
  try {
    return withGit(root, (git) => {
      const r = git.local(["config", "--local", "--get", "remote.origin.url"]);
      return r.ok ? parseRepository(r.out) : null;
    });
  } catch {
    return null;
  }
}

/** The account gh is signed in with, or null. */
export function githubLogin(): string | null {
  const { value } = ghApi<{ login?: unknown }>(gh, "github.com", "user");
  return typeof value?.login === "string" ? value.login : null;
}

function withGit<T>(root: string, use: (git: FactoryGit) => T): T {
  const git = new FactoryGit(root);
  try {
    return use(git);
  } finally {
    git.close();
  }
}

/** Changes the `saves` key of factory.yaml on disk and nothing else. */
function setSaves(f: Factory, saves: NonNullable<FactoryConfig["saves"]>): Factory {
  const path = join(f.root, "factory.yaml");
  const doc = parseDocument(readFileSync(path, "utf8"));
  doc.set("saves", saves);
  writeAtomic(path, String(doc));
  return { ...f, config: { ...f.config, saves } };
}

/** Makes the factory folder a git repository of its own when it isn't in one. No template, so no hook comes with it. */
function ensureRepository(f: Factory, say: Say): void {
  try {
    withGit(f.root, () => null);
  } catch (e) {
    if (!(e instanceof NoRepository)) throw e;
    const r = gitInit(f.root);
    if (r) throw new SaveProblem(`git couldn't make ${f.root} a repository: ${r}`);
    say("Made the factory folder a git repository");
  }
}

function gitInit(root: string): string | null {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|TEMPLATE_DIR)$/.test(k)));
  const r = Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", "--template=", root], { env });
  return r.exitCode === 0 ? null : r.stderr.toString().trim().split("\n")[0] ?? "it gave no reason";
}

/** Drafts a person hasn't taken yet: what gw proposes beside their file, and a promoted blueprint nobody has reviewed. */
const DRAFT = /\.proposed\.[^/]+$|\/(?:blueprint\.draft|scrub-report)\.md$/;
const factoryFiles = (git: FactoryGit, f: Factory, plays: boolean) => check(f, gather(git, factoryPaths(f, plays)).filter((x) => !DRAFT.test(x.path)));

/** Everything in the factory that git may have, except hidden files (its .gitignore aside) and plays a stage is running. */
function factoryPaths(f: Factory, plays: boolean): string[] {
  const top = readdirSync(f.root).filter((x) => (!x.startsWith(".") || x === ".gitignore") && x !== "plays" && x !== "index");
  if (!plays) return top;
  const still = playDirs(f).filter((ref) => {
    try {
      return loadPlay(f, ref).status !== "running";
    } catch {
      return false; // a damaged play isn't put in git as if it were whole
    }
  });
  return [...top, ...still.flatMap((ref) => [`plays/${refString(ref)}`, `index/${refString(ref)}.md`])];
}

/**
 * The first commit of a repository that has none: the factory as it is now, checked like every other. Null when there are
 * commits already, or something is staged: a repository a person has begun is theirs to commit to.
 */
function firstCommit(f: Factory, git: FactoryGit, say: Say): string | null {
  if (git.ref("HEAD")) return null;
  const branch = headBranch(git)?.replace(/^refs\/heads\//, "") ?? "main";
  const index = indexFile(git);
  if (existsSync(index)) {
    const staged = git.must("read what is staged", ["ls-files", "-z"], { env: { GIT_INDEX_FILE: index } });
    if (staged) throw new SaveProblem("something is staged in this repository and it has no commit yet, so gw left it alone. Make the first commit yourself", `git -C ${shellArg(git.root)} commit -m "factory: initial"`);
  }
  // Plays from before there was an index get their page now, so the commit is whole.
  for (const ref of playDirs(f)) {
    try {
      if (loadPlay(f, ref).status !== "running") writeIndexEntry(f, ref);
    } catch {
      /* a damaged play has no page, and factoryPaths leaves it out */
    }
  }
  // On a branch of its own first: commitFiles never writes to the one that is checked out.
  const made = commitFiles(git, { branch: "greenware-first", base: null, message: "factory: the first commit", files: () => factoryFiles(git, f, true) });
  git.setRef(`refs/heads/${branch}`, made.commit!, null);
  git.local(["update-ref", "-d", "refs/heads/greenware-first"]);
  git.must("read the commit", ["read-tree", made.commit!], { env: { GIT_INDEX_FILE: index } });
  for (const ref of playDirs(f)) if (git.own(["cat-file", "-e", `${made.commit}:plays/${refString(ref)}`]).ok) recordOnMain(f, ref, made.commit!);
  say(`Committed the factory as it is now, on ${branch}`);
  return made.commit;
}

const indexFile = (git: FactoryGit): string => git.local(["rev-parse", "--path-format=absolute", "--git-path", "index"]).out.trim();

/** What every choice brings: the ignores that keep private files out, and the guide for agents. */
function prepare(f: Factory, say: Say): void {
  const lacking = missingIgnores(f.root);
  if (lacking.length) {
    addMissingIgnores(f.root, lacking);
    say(`Added ${lacking.length} ${lacking.length === 1 ? "line" : "lines"} to .gitignore that keep client data and logins out`);
  }
  const wrote = writeFactoryGuide(f.root);
  if (wrote.length) say(`Wrote ${wrote.join(" and ")}: the map of this factory for agents`);
}

/** A SaveProblem as the error a command prints: what is wrong, then `next:`. */
export function asFactoryError(e: unknown): unknown {
  if (!(e instanceof SaveProblem)) return e;
  // A file, a branch, git or gh keeps the name it has.
  const text = /^(?!gh?w?\b|git\b)[a-z']+ /.test(e.message) ? `${e.message.charAt(0).toUpperCase()}${e.message.slice(1)}` : e.message;
  return new FactoryError(`${text}.${e.next ? `\nnext: ${e.next}` : ""}`);
}

export function chooseComputer(f: Factory, say: Say): Factory {
  try {
    ensureRepository(f, say);
    prepare(f, say);
    const next = setSaves(f, { to: "computer" });
    withGit(f.root, (git) => firstCommit(next, git, say));
    return next;
  } catch (e) {
    throw asFactoryError(e);
  }
}

/** The repository isn't on GitHub, or this account can't see it. */
export class NoSuchRepository extends FactoryError {
  constructor(readonly repository: string) {
    const name = repository.replace(/^github\.com\//, "");
    super(`The signed-in gh account can't see ${repository}, so nothing was chosen. If it doesn't exist yet, gw can create it as a private one.\nnext: gw save --to github --repo ${name} --create`);
  }
}

/**
 * Saves plays to a private repository from now on. Everything about the repository is checked before factory.yaml
 * changes, so a refused choice leaves saving as it was.
 */
export function chooseGitHub(f: Factory, repository: string, opts: { create?: boolean }, say: Say): Factory {
  try {
    const [host, owner, name] = repository.split("/");
    const seen = ghApi<{ id?: unknown }>(gh, host!, `repos/${owner}/${name}`);
    if (!seen.value && /HTTP 404|not found/i.test(`${seen.ran.err}${seen.ran.out}`)) {
      if (!opts.create) throw new NoSuchRepository(repository);
      const made = gh(["repo", "create", repository, "--private"], { timeout: 30_000 });
      if (!made.ok) throw new SaveProblem(`GitHub didn't create ${repository}: ${said(made)}`);
      say(`Created ${repository}, private`);
    }
    const to = readRepository(gh, repository);
    ensureRepository(f, say);
    prepare(f, say);
    const next = setSaves(f, { to: "github", repository });
    withGit(f.root, (git) => {
      const { base } = fetchFrom(git, to);
      if (!base) {
        firstCommit(next, git, say);
        const head = git.ref("HEAD")!;
        // History gw didn't make may hold what its checks never saw: sending it is the person's to do.
        if (!onlyGws(git, head, null)) throw new SaveProblem(`${repository} is empty, and this folder has commits of its own, which gw doesn't send for you. Push them once, then choose again`, `git -C ${shellArg(git.root)} push ${to.url} HEAD:refs/heads/${to.defaultBranch}`);
        push(git, to, head, to.defaultBranch);
        fetchFrom(git, to);
        say(`Pushed it to ${repository}`);
      }
      if (!git.local(["config", "--local", "--get", "remote.origin.url"]).ok) git.local(["remote", "add", "origin", to.url]);
    });
    rememberRepository(f.root, repository);
    return next;
  } catch (e) {
    throw asFactoryError(e);
  }
}

export interface SavedAll {
  saved: SaveRecord[];
  /** Plays left as they are, and why. */
  left: { play: string; why: string }[];
}

/** Saves every play that no stage is running, or only those with an open pull request. */
export function saveAll(f: Factory, onlyOpen: (r: string) => boolean = () => true): SavedAll {
  const out: SavedAll = { saved: [], left: [] };
  for (const ref of playDirs(f)) {
    if (!onlyOpen(refString(ref))) continue;
    try {
      out.saved.push(saveNow(f, ref));
    } catch (e) {
      out.left.push({ play: refString(ref), why: (e as Error).message.split("\n")[0]! });
    }
  }
  return out;
}

const FILES_BRANCH = "greenware-files";

/** The factory's own files (settings, client context, blueprints) as they are now, on one branch with one pull request. */
export function saveFactoryFiles(f: Factory): { branch: string; pullRequest?: PullRequest; unchanged: boolean } {
  const s = saveSettings(f);
  if (!s.to) throw new FactoryError("Nobody has chosen where plays are saved yet, so nothing was saved.\nnext: gw save --to github --repo <owner/name>");
  if (s.to === "github" && !s.chosenHere) throw new FactoryError(`factory.yaml names ${s.repository}, and nobody chose it on this computer.\nnext: gw save --to github --repo ${s.repository}`);
  try {
    return withGit(f.root, (git) => {
      const to = s.to === "github" ? readRepository((a, o) => git.gh(a, o), s.repository!) : null;
      if (to) fetchFrom(git, to);
      const base = to ? git.ref(BASE_REF) : git.ref("HEAD");
      const saved = commitFiles(git, { branch: FILES_BRANCH, base, message: "factory: settings and client files", files: () => factoryFiles(git, f, false) });
      if (saved.onMain) return { branch: FILES_BRANCH, unchanged: true };
      if (!to) return { branch: FILES_BRANCH, unchanged: false };
      push(git, to, saved.commit!, FILES_BRANCH);
      const pr = pullRequest(git, to, FILES_BRANCH, { title: "Factory settings and client files", body: "The factory's own files as they are on the computer that runs it: `factory.yaml`, the guide for agents, blueprints, and each client's context, standards, decisions and answers. Plays have pull requests of their own.\n\nGreenware opened this pull request because a person ran `gw save --files`. It never merges it.\n" });
      return { branch: FILES_BRANCH, pullRequest: pr, unchanged: false };
    });
  } catch (e) {
    throw asFactoryError(e);
  }
}

// ---------------------------------------------------------------- after a merge

/** Files gw keeps writing: when they differ from the merged ones, the ones here are newer. */
const GWS = /^(?:plays|index)\/|^clients\/[^/]+\/(?:lessons\/|(?:answers|audiences|audience-recipes|decisions|workspace|resources)\.)/;

/**
 * Brings the checked-out main branch up to what GitHub has. `git pull` refuses here: a merged play's files are already in
 * the folder, untracked. This takes in what is missing, keeps what is there, and stops before anything when a file a
 * person changed would be replaced.
 */
export function pullMain(f: Factory): { from: string | null; to: string; written: string[]; branch: string } {
  const s = saveSettings(f);
  if (s.to !== "github" || !s.repository) throw new FactoryError("Plays are saved on this computer only, so there is nothing to bring in from GitHub.\nnext: gw save");
  if (!s.chosenHere) throw new FactoryError(`factory.yaml names ${s.repository}, and nobody chose it on this computer.\nnext: gw save --to github --repo ${s.repository}`);
  try {
    return withGit(f.root, (git) => {
      const to = readRepository((a, o) => git.gh(a, o), s.repository!);
      const { base } = fetchFrom(git, to);
      if (!base) throw new SaveProblem(`${s.repository} has no ${to.defaultBranch} branch yet`);
      const branch = headBranch(git);
      if (branch !== `refs/heads/${to.defaultBranch}`) throw new SaveProblem(`this folder isn't on ${to.defaultBranch}`, `git -C ${shellArg(git.root)} switch ${to.defaultBranch}`);
      const head = git.ref("HEAD");
      if (head === base) return { from: head, to: base, written: [], branch: to.defaultBranch };
      const byHand = `git -C ${shellArg(git.root)} status`;
      if (head && !git.isAncestor(head, base)) throw new SaveProblem(`${to.defaultBranch} here has commits GitHub doesn't, so bringing it up to date is for you to do with git`, byHand);
      const index = indexFile(git);
      const real = { env: { GIT_INDEX_FILE: index } };
      if (git.local(["config", "--type=bool", "--get", "core.sparseCheckout"]).out.trim() === "true") throw new SaveProblem("this is a sparse checkout, so bringing it up to date is for you to do with git", byHand);
      if (existsSync(index) && (head ? !git.own(["diff-index", "--cached", "--quiet", head, "--"], real).ok : git.must("read what is staged", ["ls-files", "-z"], real) !== "")) throw new SaveProblem("you have staged changes, and gw doesn't touch them. Commit or unstage them first", byHand);
      const plan = incoming(git, head, base);
      // git's own rule for paths that would reach its folder on any disk, before a file is written.
      git.must("take the main branch's file names", ["-c", "core.protectHFS=true", "-c", "core.protectNTFS=true", "read-tree", base]);
      if (plan.clash.length) throw new SaveProblem(`${printable(plan.clash[0]!)}${plan.clash.length > 1 ? ` and ${plan.clash.length - 1} more` : ""} changed both here and on GitHub, so nothing was changed. Commit your version on a branch of its own, then switch back and run this again`, byHand);
      for (const x of plan.write) {
        const at = join(git.root, x.path);
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, x.bytes, { mode: x.mode === "100755" ? 0o755 : 0o644 });
      }
      for (const path of plan.remove) rmSync(join(git.root, path));
      git.must("read the main branch", ["read-tree", base], real);
      git.setRef(`refs/heads/${to.defaultBranch}`, base, head);
      git.local(["update-index", "-q", "--refresh"], { env: { GIT_OPTIONAL_LOCKS: "1" } });
      return { from: head, to: base, written: plan.write.map((x) => x.path), branch: to.defaultBranch };
    });
  } catch (e) {
    throw asFactoryError(e);
  }
}

/** What going from `head` to `base` writes and removes on disk, and the files where that would lose a person's change. */
function incoming(git: FactoryGit, head: string | null, base: string): { write: { path: string; mode: string; bytes: Buffer }[]; remove: string[]; clash: string[] } {
  const empty = git.must("start from nothing", ["hash-object", "-t", "tree", "-w", "--stdin"]).trim();
  const cells = git.must("compare the main branch", ["diff-tree", "-r", "-z", "--no-renames", "--no-ext-diff", head ?? empty, base]).split("\0");
  const out: ReturnType<typeof incoming> = { write: [], remove: [], clash: [] };
  for (let i = 0; i + 1 < cells.length; i += 2) {
    const [, mode = "", was = "", id = ""] = cells[i]!.slice(1).split(" ");
    const path = cells[i + 1]!;
    if (/^\.greenware(?:\/|$)/i.test(path) || path.split("/").some((x) => /^(?:\.git|git~\d+|\.\.?)$/i.test(x))) throw new SaveProblem(`the main branch on GitHub holds ${printable(path)}, which no factory's repository should, so nothing was changed`);
    const linked = path.split("/").some((_, n, all) => n > 0 && lstatSync(join(git.root, all.slice(0, n).join("/")), { throwIfNoEntry: false })?.isSymbolicLink());
    const at = lstatSync(join(git.root, path), { throwIfNoEntry: false });
    const here = at?.isFile() ? git.must("read a file", ["hash-object", "--no-filters", "--", join(git.root, path)]).trim() : null;
    if (/^0+$/.test(id)) {
      if (here === was && !linked) out.remove.push(path);
      continue; // changed here, or gone already: it stays as it is
    }
    if (here === id) continue;
    // A link, a submodule or a folder in the way: git's own tools handle those.
    if (linked || !/^100/.test(mode) || (at && !at.isFile())) out.clash.push(path);
    else if (here === null || here === was) out.write.push({ path, mode, bytes: git.bytes(["cat-file", "blob", id]) });
    else if (!GWS.test(path)) out.clash.push(path);
  }
  return out;
}
