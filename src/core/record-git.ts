/**
 * Plays saved to git by gw itself (ORCHID-753). When a play passes a milestone (its idea accepted, Gate A, Gate B,
 * published and documented), its files become one commit on the play's own branch, `greenware/<client>/<play>`; when the
 * factory saves to GitHub, the branch is pushed and its draft pull request is opened or brought up to date.
 *
 * - The commit is made beside the person's work, never in it: their branch, files and staged changes stay as they are.
 *   It holds what the main branch holds plus this play's files, so two plays never carry each other's.
 * - Nothing is pushed unless GitHub says the repository is private, and it is the one this computer's person chose. A
 *   push never replaces a commit on GitHub, and gw never merges.
 * - The play holds its run lease for the save, so no stage runs meanwhile. A save that fails is written down, shown in
 *   the inbox and tried again at the next milestone; it never stops the play.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { decided } from "../cli/git-asked.ts";
import { readyToCommit } from "../cli/private-files.ts";
import { RECIPES_FILE } from "./audience-recipes.ts";
import { type Factory, FactoryError, stateDir } from "./factory.ts";
import { nowIso, readText, writeJson } from "./fsutil.ts";
import { loadApproval } from "./gates.ts";
import { readFactorySecret, signRecord } from "./integrity.ts";
import { PlayBusyError, withPlayLease } from "./lease.ts";
import { lessonsPath, recordNextTime } from "./next-time.ts";
import { indexPath, pullRequestBody, pullRequestTitle, writeIndexEntry } from "./play-card.ts";
import { appendEvent, loadPlay, type PlayRef, playDirs, refString } from "./play.ts";
import { hidePrivate } from "./private-data.ts";
import { printable, shellArg } from "./printable.ts";
import { oneLine } from "./reasons.ts";
import { FactoryGit, ghApi, githubProblem, SaveProblem } from "./safe-git.ts";
import { FactoryConfig, type PlayState } from "./schemas.ts";

export type Milestone = "idea" | "gate_a" | "gate_b" | "done" | "retired";

const MILESTONE_WORDS: Record<Milestone, string> = { idea: "idea accepted", gate_a: "Gate A approved", gate_b: "Gate B approved", done: "published and documented", retired: "retired" };

export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
}

/** What the last save of a play did. Kept in .greenware/saves/, on this computer only. */
export interface SaveRecord {
  play: string;
  milestone: Milestone;
  at: string;
  /** Where it was to be saved then. */
  to: "computer" | "github";
  branch: string;
  /** The play's newest commit on its branch here. */
  commit?: string;
  /** The newest commit GitHub has. */
  pushed?: string;
  repository?: string;
  pullRequest?: PullRequest;
  /** The main branch holds all of it: its pull request was merged, or it was in the first commit. */
  onMain?: true;
  /** Why it isn't saved yet, or not all the way. */
  problem?: string;
  /** What to run about it. */
  next?: string;
}

// ---------------------------------------------------------------- where plays are saved

export interface SaveSettings {
  to: "computer" | "github" | null;
  repository: string | null;
  /**
   * The person at this computer chose this repository here. The factory's own files can't say so: a factory copied from
   * someone else would otherwise send plays to a repository of theirs.
   */
  chosenHere: boolean;
}

interface Choices {
  [root: string]: { repository?: string; at?: string; offeredAt?: string; answeredAt?: string };
}

const choicesPath = () => join(stateDir(), "saves.json");
const rootKey = (root: string): string => {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
};

function choices(): Choices {
  try {
    const v = JSON.parse(readText(choicesPath()) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Choices) : {};
  } catch {
    return {}; // nothing is taken as chosen from a file nobody can read
  }
}

function remember(root: string, more: Choices[string]): void {
  const all = choices();
  writeJson(choicesPath(), { ...all, [rootKey(root)]: { ...all[rootKey(root)], ...more } });
}

export const rememberRepository = (root: string, repository: string): void => remember(root, { repository, at: nowIso() });

export function saveSettings(f: Factory): SaveSettings {
  const s = f.config.saves;
  const repository = s?.repository ?? null;
  return { to: s?.to ?? null, repository, chosenHere: repository !== null && choices()[rootKey(f.root)]?.repository?.toLowerCase() === repository.toLowerCase() };
}

/** The person has answered setup's question, whatever they said, so it isn't asked again. */
export const answeredOffer = (root: string): boolean => choices()[rootKey(root)]?.answeredAt !== undefined;
export const offerAnswered = (root: string): void => remember(root, { offeredAt: nowIso(), answeredAt: nowIso() });

/** The one line that offers it to a factory whose person hasn't chosen, the first time only; null after that. */
export function offerOnce(f: Factory): string | null {
  if (f.config.saves || choices()[rootKey(f.root)]?.offeredAt) return null;
  remember(f.root, { offeredAt: nowIso() });
  return "New: gw can save every play, and what it taught, to a private GitHub repository with pull requests, or to git on this computer only. Choose with gw save.";
}

// ---------------------------------------------------------------- what the last save did

export const playBranch = (ref: PlayRef): string => `greenware/${ref.client}/${ref.id}`;
const recordPath = (f: Factory, ref: PlayRef) => join(f.root, ".greenware", "saves", `${ref.client}--${ref.id}.json`);

export function readSave(f: Factory, ref: PlayRef): SaveRecord | null {
  try {
    const v = JSON.parse(readText(recordPath(f, ref)) ?? "null") as SaveRecord | null;
    return v && typeof v === "object" && v.play === refString(ref) ? v : null;
  } catch {
    return null;
  }
}

/** Plays whose last save didn't get all the way, for the inbox. None while saving is off. */
export function unsaved(f: Factory, client?: string): SaveRecord[] {
  if (!f.config.saves) return [];
  return playDirs(f, client).flatMap((ref) => {
    const r = readSave(f, ref);
    return r?.problem ? [r] : [];
  });
}

/** One line for a person: where the play is saved, or why it isn't yet. */
export function saveLine(r: SaveRecord): string {
  const where = r.pullRequest ? `pull request ${r.pullRequest.url}${r.pullRequest.state === "open" ? "" : `, ${r.pullRequest.state}`}` : r.onMain ? "in the main branch" : r.to === "github" && r.pushed ? `branch ${r.branch} in ${r.repository}` : `git branch ${r.branch} on this computer`;
  if (!r.problem) return `Saved: ${where}`;
  return `Not saved yet: ${r.problem}. ${r.commit ? `It is kept in ${r.pullRequest || r.pushed ? "git" : `git branch ${r.branch}`} on this computer, and gw` : "The play goes on; gw"} tries again at its next milestone`;
}

// ---------------------------------------------------------------- the files

export interface SavedFile {
  path: string;
  bytes: Buffer;
}

const NOT_ITS_OWN = "is a link, and gw saves only files that are in the folder themselves";

/** Every file under `rel`, and every link. Hidden files (`.DS_Store`, `.greenware/`) are left out. */
function walk(root: string, rel: string, files: string[], links: string[]): void {
  const at = lstatSync(join(root, rel), { throwIfNoEntry: false });
  if (at?.isSymbolicLink()) links.push(rel);
  else if (at?.isFile()) files.push(rel);
  else if (at?.isDirectory()) for (const name of readdirSync(join(root, rel)).sort()) if (!name.startsWith(".")) walk(root, `${rel}/${name}`, files, links);
}

/** The files under `paths` (from the factory's root) that .gitignore lets in. Throws on a link: it would take in a file from somewhere else. */
export function gather(git: FactoryGit, paths: readonly string[]): SavedFile[] {
  const files: string[] = [];
  const links: string[] = [];
  for (const p of paths) {
    const above = p.split("/").map((_, i, all) => all.slice(0, i).join("/")).find((dir) => dir && lstatSync(join(git.root, dir), { throwIfNoEntry: false })?.isSymbolicLink());
    if (above) throw new SaveProblem(`${above} ${NOT_ITS_OWN}`);
    walk(git.root, p, files, links);
  }
  const found = [...files, ...links];
  if (!found.length) return [];
  const rules = decided(git.root, found, git.privateDir);
  if (!rules) throw new SaveProblem("git couldn't say which files .gitignore keeps out");
  const kept = (path: string) => !rules.get(path) || rules.get(path)!.pattern.startsWith("!");
  const link = links.find(kept);
  if (link) throw new SaveProblem(`${printable(link)} ${NOT_ITS_OWN}`);
  return files.filter(kept).map((path) => ({ path, bytes: readFileSync(join(git.root, path)) }));
}

/** The same files, once none holds a login, a key, contacts or rows of data. Throws naming the file that does. */
export function check(f: Factory, files: readonly SavedFile[]): SavedFile[] {
  const { files: ready, refused } = readyToCommit(files);
  const secret = readFactorySecret(f.root)?.toString("hex");
  const signing = secret ? ready.find((x) => x.bytes.includes(secret)) : undefined;
  if (signing) refused.unshift({ path: signing.path, why: "holds this factory's signing secret" });
  if (!refused.length) return ready;
  const [first, ...rest] = refused;
  const more = rest.length ? ` (${rest.length} more: ${rest.slice(0, 3).map((x) => printable(x.path)).join(", ")}${rest.length > 3 ? ", …" : ""})` : "";
  throw new SaveProblem(`${printable(first!.path)} ${first!.why}, and gw doesn't put that in git${more}. Take it out of the file, or add the file to .gitignore`);
}

/** A file as a commit holds it, or null. */
function fileIn(git: FactoryGit, commit: string | null, path: string): string | null {
  if (!commit) return null;
  const r = git.own(["cat-file", "blob", `${commit}:${path}`]);
  return r.ok ? r.out : null;
}

/**
 * The client's own files that approving Gate B added to, as the main branch has them plus what this play added: its lines
 * of answers.jsonl, its recipes in audience-recipes.json. What other plays added since is theirs to save. The markdown
 * beside each is the current rendering.
 */
function sharedFiles(f: Factory, git: FactoryGit, ref: PlayRef, start: string | null): SavedFile[] {
  const dir = `clients/${ref.client}`;
  const name = refString(ref);
  const onDisk = (file: string) => readText(join(git.root, dir, file));
  const out: SavedFile[] = [];
  const add = (file: string, text: string | null) => text !== null && out.push({ path: `${dir}/${file}`, bytes: Buffer.from(text) });
  const playOf = (line: string): unknown => {
    try {
      return (JSON.parse(line) as { play?: unknown }).play;
    } catch {
      return null;
    }
  };
  const mine = (onDisk("answers.jsonl") ?? "").split("\n").filter((l) => l.trim() && playOf(l) === name);
  if (mine.length) {
    const before = (fileIn(git, start, `${dir}/answers.jsonl`) ?? "").split("\n").filter((l) => l.trim());
    add("answers.jsonl", `${[...before, ...mine.filter((l) => !before.includes(l))].join("\n")}\n`);
    add("answers.md", onDisk("answers.md"));
  }
  const recipes = (text: string | null) => {
    try {
      const v = JSON.parse(text ?? "{}") as { recipes?: { key: string; play: string }[] };
      return Array.isArray(v.recipes) ? v.recipes : [];
    } catch {
      return [];
    }
  };
  const all = recipes(onDisk(RECIPES_FILE));
  const own = all.filter((r) => r.play === name);
  if (own.length) {
    const merged = [...recipes(fileIn(git, start, `${dir}/${RECIPES_FILE}`)).filter((r) => !own.some((o) => o.key === r.key)), ...own].sort((a, b) => a.key.localeCompare(b.key));
    // Nothing of another play's is missing: the file as it is, with the signature it has.
    add(RECIPES_FILE, JSON.stringify(merged) === JSON.stringify(all) ? onDisk(RECIPES_FILE) : `${JSON.stringify(signRecord(git.root, { recipes: merged }), null, 2)}\n`);
    add("audiences.md", onDisk("audiences.md"));
  }
  return out;
}

// ---------------------------------------------------------------- one commit

/** Every commit gw makes by itself ends with this line, which is how it tells its own from a person's. */
const SIGNATURE = "Saved-by: Greenware";
/** The main branch as GitHub last had it. A ref of gw's own: origin may be another repository. */
export const BASE_REF = "refs/greenware/base";

export const headBranch = (git: FactoryGit): string | null => {
  const r = git.local(["symbolic-ref", "--quiet", "HEAD"]);
  return r.ok ? r.out.trim() : null;
};

/** All commits in `tip` and not in `base` are gw's. */
export function onlyGws(git: FactoryGit, tip: string, base: string | null): boolean {
  const log = git.must("read the branch's history", ["log", "--format=%B%x00", tip, ...(base ? ["--not", base] : []), "--"]);
  return log.split("\0").filter((x) => x.trim()).every((x) => x.trimEnd().endsWith(SIGNATURE));
}

export interface CommitPlan {
  branch: string;
  /** The main branch the commit goes on top of. */
  base: string | null;
  message: string;
  /** A folder whose files this commit owns whole: one of its files that isn't on disk any more is taken out. */
  owns?: string;
  /** What the commit holds, given the commit it starts from. */
  files: (start: string | null) => SavedFile[];
}

/**
 * Commits the plan's files on its branch, on top of the main branch, without touching the person's branch, index or
 * files. When the main branch has moved on, the new commit joins the two, so the pull request never conflicts over files
 * of other plays. With commits on the branch that aren't gw's, theirs are kept as they are and only the plan's files change.
 */
export function commitFiles(git: FactoryGit, plan: CommitPlan): { commit: string | null; onMain: boolean } {
  const name = `refs/heads/${plan.branch}`;
  if (headBranch(git) === name) throw new SaveProblem(`${plan.branch} is the branch you have checked out, and gw doesn't commit under your hands`, `git -C ${shellArg(git.root)} switch main`);
  const tip = git.ref(name);
  const { base } = plan;
  let start = tip ?? base;
  let parents = start ? [start] : [];
  if (tip && base && !git.isAncestor(base, tip)) {
    if (git.isAncestor(tip, base)) [start, parents] = [base, [base]];
    else if (onlyGws(git, tip, base)) [start, parents] = [base, [tip, base]];
  }
  const files = plan.files(start);
  if (start) git.must("read the branch", ["read-tree", start]);
  else git.must("start an index", ["read-tree", "--empty"]);
  const gone = start && plan.owns ? git.must("list the branch's files", ["ls-tree", "-r", "-z", "--name-only", start, "--", `${plan.owns}/`]).split("\0").filter((p) => p && !lstatSync(join(git.root, p), { throwIfNoEntry: false })) : [];
  const ids = blobs(git, files);
  const zero = "0".repeat((start ?? ids[0] ?? "0".repeat(40)).length);
  git.must("list the files", ["update-index", "-z", "--index-info"], { input: [...gone.map((p) => `0 ${zero}\t${p}\0`), ...files.map((x, i) => `100644 ${ids[i]}\t${x.path}\0`)].join("") });
  const tree = git.must("write the files", ["write-tree"]).trim();
  const same = start !== null && git.must("read the branch", ["rev-parse", `${start}^{tree}`]).trim() === tree;
  // The main branch has all of it already, so there is nothing to commit, send or open a pull request for.
  if (same && start === base) return { commit: tip ?? base, onMain: true };
  if (same && start === tip) return { commit: tip, onMain: false };
  const who = git.local(["var", "GIT_COMMITTER_IDENT"]);
  const person = /^(.*) <(.*)> \d+ [+-]\d+$/.exec(who.out.trim());
  if (!who.ok || !person) throw new SaveProblem("git has no name and email for you", 'git config --global user.name "<your name>" && git config --global user.email "<your email>"');
  const env = { GIT_AUTHOR_NAME: person[1]!, GIT_AUTHOR_EMAIL: person[2]!, GIT_COMMITTER_NAME: person[1]!, GIT_COMMITTER_EMAIL: person[2]! };
  const commit = git.must("commit the files", ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: `${plan.message}\n\n${SIGNATURE}\n`, env }).trim();
  git.setRef(name, commit, tip);
  return { commit, onMain: false };
}

/** Writes each file's bytes as they are, no filter or line-ending rule in between, and returns their ids in order. */
function blobs(git: FactoryGit, files: readonly SavedFile[]): string[] {
  if (!files.length) return [];
  const dir = join(git.privateDir, "files");
  mkdirSync(dir, { recursive: true });
  const paths = files.map((x, i) => {
    const at = join(dir, String(i));
    writeFileSync(at, x.bytes);
    return at;
  });
  const ids = git.must("store the files", ["hash-object", "-w", "--no-filters", "--stdin-paths"], { input: `${paths.join("\n")}\n` }).trim().split("\n");
  if (ids.length !== files.length) throw new SaveProblem("git stored only some of the files");
  return ids;
}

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
    throw new SaveProblem(`${repository} is ${is}, and plays hold client context, so nothing was sent. Make it private, or choose another`, "gw save --to github --repo <owner>/<name>");
  }
  if (typeof value.full_name !== "string" || value.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
    throw new SaveProblem(`${repository} is now ${printable(String(value.full_name ?? "another repository"))} on GitHub, so nothing was sent. If that is yours, choose it`, "gw save --to github --repo <owner>/<name>");
  }
  return { repository, host, owner, name, url: `https://${host}/${owner}/${name}.git`, defaultBranch: typeof value.default_branch === "string" && value.default_branch ? value.default_branch : "main" };
}

/** Brings the main branch, and one other when it is there, up to date from GitHub. Returns their commits. */
export function fetchFrom(git: FactoryGit, to: Remote, branch?: string): { base: string | null; tip: string | null } {
  const heads = git.remote(["ls-remote", "--heads", "--", to.url]);
  if (!heads.ok) throw githubProblem(heads, "git couldn't read the repository", to.repository);
  const at = (name: string) => heads.out.split("\n").map((l) => l.split("\t")).find(([, r]) => r === `refs/heads/${name}`)?.[0] ?? null;
  const base = at(to.defaultBranch);
  const tip = branch ? at(branch) : null;
  const want = [base && `refs/heads/${to.defaultBranch}`, tip && `refs/heads/${branch}`].filter((x): x is string => Boolean(x));
  if (want.length) {
    const got = git.remote(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", to.url, ...want.map((r, i) => `+${r}:refs/seen/${i}`)]);
    if (!got.ok) throw githubProblem(got, "git couldn't read the repository", to.repository);
  }
  if (base) {
    const known = git.ref(BASE_REF);
    if (known !== base) git.setRef(BASE_REF, base, known);
  }
  return { base, tip };
}

/** Takes what the branch on GitHub has that this computer doesn't, unless someone changed the play's own files there. */
function takeIn(git: FactoryGit, branch: string, theirs: string | null, owned: (path: string) => boolean): void {
  if (!theirs) return;
  const name = `refs/heads/${branch}`;
  const ours = git.ref(name);
  if (ours && git.isAncestor(theirs, ours)) return;
  if (ours && !git.isAncestor(ours, theirs)) throw new SaveProblem(`${branch} on GitHub has commits this computer doesn't, and the other way round. gw never replaces them. Was the play run on another computer?`);
  if (ours && !onlyGws(git, theirs, ours)) {
    const changed = git.must("compare the branch", ["diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", ours, theirs]).split("\0").find((p) => p && owned(p));
    if (changed) throw new SaveProblem(`someone changed ${printable(changed)} on ${branch} in GitHub, and gw doesn't overwrite that. Undo the change there, or merge the pull request first`);
  }
  git.setRef(name, theirs, ours);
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

// ---------------------------------------------------------------- saving a play

/** The last milestone a play has passed. */
export function milestoneOf(f: Factory, play: PlayState): Milestone {
  if (play.status === "retired") return "retired";
  if (play.status === "done") return "done";
  if (loadApproval(f, play, "B")?.decision === "approved") return "gate_b";
  return loadApproval(f, play, "A")?.decision === "approved" ? "gate_a" : "idea";
}

function messageFor(f: Factory, ref: PlayRef, milestone: Milestone): string {
  const gate = milestone === "gate_a" ? "A" : milestone === "gate_b" ? "B" : null;
  const a = gate && loadApproval(f, ref, gate);
  return `${refString(ref)}: ${MILESTONE_WORDS[milestone]}${a ? `\n\nApproved by ${oneLine(hidePrivate(a.by))} on ${a.at.slice(0, 10)}.` : ""}`;
}

/** Everything one save does, with the play's lease held. The record says how far it got. */
function saveHeld(f: Factory, ref: PlayRef, milestone: Milestone, settings: SaveSettings): SaveRecord {
  const branch = playBranch(ref);
  const before = readSave(f, ref);
  const rec: SaveRecord = {
    play: refString(ref), milestone, at: nowIso(), to: settings.to!, branch,
    ...(before?.commit ? { commit: before.commit } : {}),
    ...(settings.repository && before?.repository === settings.repository ? { repository: settings.repository, ...(before.pushed ? { pushed: before.pushed } : {}), ...(before.pullRequest ? { pullRequest: before.pullRequest } : {}) } : settings.repository ? { repository: settings.repository } : {}),
  };
  // Written first: a save cut short by a closed terminal is one that isn't done.
  writeRecord(f, ref, { ...rec, problem: "the last save was cut short", next: `gw save ${refString(ref)}` });
  const fail = (e: unknown) => {
    const p = e instanceof SaveProblem ? e : null;
    rec.problem = p ? p.message : `something went wrong (${oneLine(hidePrivate((e as Error).message)).slice(0, 200)})`;
    rec.next = p?.next ?? `gw save ${refString(ref)}`;
  };
  let git: FactoryGit | null = null;
  try {
    if (loadPlay(f, ref).status === "running") throw new SaveProblem("a stage was running");
    writeIndexEntry(f, ref, rec.pullRequest?.url);
    git = new FactoryGit(f.root);
    let to: Remote | null = null;
    const owns = `plays/${refString(ref)}`;
    const ownFiles = [indexPath(ref), lessonsPath(ref)];
    if (settings.to === "github") {
      // GitHub is asked first, so the commit goes on top of its main branch. When it can't be, the commit is made all the same.
      try {
        if (!settings.repository) throw new SaveProblem("no repository is chosen", "gw save --to github --repo <owner>/<name>");
        if (!settings.chosenHere) throw new SaveProblem(`factory.yaml names ${settings.repository}, and nobody chose it on this computer`, `gw save --to github --repo ${settings.repository}`);
        const g = git;
        to = readRepository((a, o) => g.gh(a, o), settings.repository);
        const seen = fetchFrom(git, to, branch);
        if (!seen.base) throw new SaveProblem(`${settings.repository} has no ${to.defaultBranch} branch yet`, `gw save --to github --repo ${settings.repository}`);
        takeIn(git, branch, seen.tip, (p) => p.startsWith(`${owns}/`) || ownFiles.includes(p));
      } catch (e) {
        to = null;
        fail(e);
      }
    }
    const saved = commitFiles(git, {
      branch,
      base: settings.to === "github" ? git.ref(BASE_REF) : git.ref("HEAD"),
      message: messageFor(f, ref, milestone),
      owns,
      files: (start) => check(f, [...gather(git!, [owns, ...ownFiles]), ...(loadApproval(f, ref, "B")?.decision === "approved" ? sharedFiles(f, git!, ref, start) : [])]),
    });
    if (saved.commit) rec.commit = saved.commit;
    if (saved.onMain && (to || settings.to === "computer")) rec.onMain = true;
    if (to && saved.commit && !saved.onMain) {
      push(git, to, saved.commit, branch);
      rec.pushed = saved.commit;
      if (milestone !== "idea") rec.pullRequest = pullRequest(git, to, branch, { title: pullRequestTitle(f, ref), body: pullRequestBody(f, ref) });
    } else if (to && saved.onMain && rec.pullRequest) rec.pullRequest = { ...rec.pullRequest, state: "merged" };
  } catch (e) {
    fail(e);
  } finally {
    git?.close();
  }
  writeRecord(f, ref, rec);
  return rec;
}

const writeRecord = (f: Factory, ref: PlayRef, rec: SaveRecord): void => writeJson(recordPath(f, ref), rec);

/** A play the first commit holds is on the main branch already: that is its first save. */
export function recordOnMain(f: Factory, ref: PlayRef, commit: string): void {
  const { to, repository } = f.config.saves!;
  writeRecord(f, ref, { play: refString(ref), milestone: milestoneOf(f, loadPlay(f, ref)), at: nowIso(), to, branch: playBranch(ref), commit, ...(repository ? { repository } : {}), onMain: true });
}

/** The factory with the choice as factory.yaml has it now: a Herdr driver may have loaded it before the person chose. */
function current(f: Factory): Factory {
  try {
    const { saves } = FactoryConfig.parse(parseYaml(readFileSync(join(f.root, "factory.yaml"), "utf8")));
    return { ...f, config: { ...f.config, saves } };
  } catch {
    return f;
  }
}

/**
 * A play has passed a milestone: its index entry is written, and it is saved where the person chose. Never throws and
 * never stops the play. Null when nothing was chosen.
 */
export function saveMilestone(asked: Factory, ref: PlayRef, milestone: Milestone): SaveRecord | null {
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) return null;
  const f = current(asked);
  const settings = saveSettings(f);
  try {
    if (settings.to) return withPlayLease(f, ref, () => saveHeld(f, ref, milestone, settings));
    writeIndexEntry(f, ref);
    return null;
  } catch (e) {
    if (!settings.to) return null; // the index is a convenience; the play's own records are whole
    const busy = e instanceof PlayBusyError;
    const rec: SaveRecord = { ...(readSave(f, ref) ?? { play: refString(ref), to: settings.to, branch: playBranch(ref) }), milestone, at: nowIso(), problem: busy ? "a stage was running" : `something went wrong (${oneLine(hidePrivate((e as Error).message)).slice(0, 200)})`, next: `gw save ${refString(ref)}` };
    try {
      writeRecord(f, ref, rec);
    } catch {
      /* a disk that takes no file: the caller still gets the record */
    }
    return rec;
  }
}

/** A gate was approved, with the play's lease still held: Gate B's list for next time is kept, and the play is saved. Never throws. */
export function gateApproved(f: Factory, ref: PlayRef, gate: "A" | "B"): void {
  if (gate === "B") {
    try {
      recordNextTime(f, ref, { a: loadApproval(f, ref, "A"), b: loadApproval(f, ref, "B")! });
    } catch (e) {
      // For later plays only: its failure never undoes the approval.
      appendEvent(f, ref, "note", { nextTimeFailed: e instanceof Error ? e.message : String(e) }, "gate_b");
    }
  }
  saveMilestone(f, ref, gate === "A" ? "gate_a" : "gate_b");
}

/** Saves a play where it is, because a person asked. Throws PlayBusyError while a stage runs. */
export function saveNow(asked: Factory, ref: PlayRef): SaveRecord {
  const f = current(asked);
  const settings = saveSettings(f);
  if (!settings.to) throw new FactoryError("Nobody has chosen where plays are saved yet, so nothing was saved.\nnext: gw save --to github --repo <owner>/<name>");
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    if (play.status === "running") throw new FactoryError(`${refString(ref)} was in the middle of ${play.stage}, so it wasn't saved: a play is saved between stages.\nnext: gw show ${refString(ref)}`);
    return saveHeld(f, ref, milestoneOf(f, play), settings);
  });
}
