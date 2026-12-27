/**
 * Choosing where plays are saved (ORCHID-753), and what a choice sets up: the factory's repository, its first commit, the
 * private repository on GitHub, and the guide for agents. Also what a person asks for by name: sending the factory's own
 * files (client context, blueprints) as a pull request.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { mayHoldKeys, readyToCommit } from "../cli/private-files.ts";
import { addMissingIgnores, type Factory, FactoryError, listClients, missingIgnores } from "./factory.ts";
import { guideFiles, writeFactoryGuide } from "./factory-guide.ts";
import { nowIso, readText, writeAtomic, writeJson } from "./fsutil.ts";
import { lessonsPath } from "./next-time.ts";
import { loadPlay, type PlayRef, playDirs, refString } from "./play.ts";
import { RECIPES_FILE, readRecipesFile } from "./audience-recipes.ts";
import { indexPath, writeIndexEntry, writeUnsavedEntry } from "./play-card.ts";
import { printable, shellArg } from "./printable.ts";
import { blobs, commitFiles, commitTree, type Differs, gather, ignored, isHeldBack, type Known, mayHoldKeyLine, type Milestone, milestoneOf, namedStaying, newlyMayHoldKey, noteMissedMilestone, ownFiles, partOf, playBranch, playFiles, type PullRequest, readSent, readSentAt, recordFirst, recordHeldBack, rememberRepository, type SavedFile, savesDir, saveSettings, type SaveRecord, saveNow, type Sent, sentPath, sharedFiles, treeOf } from "./record-git.ts";
import { FactoryGit, gh, ghApi, NoRepository, said, SaveProblem } from "./safe-git.ts";
import { FactoryConfig } from "./schemas.ts";
import { deliver, fetchFrom, pullRequest, push, readRepository, recognize, recognizePlay, type Remote, type Seen, mergeShared, sharedMarks, treeAt } from "./send-save.ts";
import { check, HeldBack } from "./whole-play.ts";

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
    return withGit(root, (git) => parseRepository(git.setting("remote.origin.url") ?? ""));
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

/** factory.yaml as it is on disk at this moment, with the `saves` key changed and nothing else. */
function withSaves(f: Factory, saves: NonNullable<FactoryConfig["saves"]>): string {
  const doc = parseDocument(readFileSync(join(f.root, "factory.yaml"), "utf8"));
  doc.set("saves", saves);
  return String(doc);
}

function setSaves(f: Factory, saves: NonNullable<FactoryConfig["saves"]>): Factory {
  writeAtomic(join(f.root, "factory.yaml"), withSaves(f, saves));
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
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|TEMPLATE_DIR|DEFAULT_REF_FORMAT)$/.test(k)));
  const r = Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", "--template=", root], { env });
  return r.exitCode === 0 ? null : r.stderr.toString().trim().split("\n")[0] ?? "it gave no reason";
}

// ---------------------------------------------------------------- what gw puts in git

/**
 * The files Greenware itself writes outside the plays. Everything else in the folder is the person's and stays out:
 * invoices, notes, a folder of another client. Lessons go with the play they came from.
 */
const CLIENT_FILES = ["client.yaml", "CLAUDE.md", "standards.json", "standards.md", "standards-history.jsonl", "decisions.jsonl", "decisions.md", "fields.yaml", "field-meanings.json", "icp.json", "sheet-approvals.jsonl", "read-only-functions.json", "functions.json", "functions.md", "workspace.json", "resources.json"];
const BLUEPRINT = "blueprint.md";

/** Paths of the factory's own files, whether or not they are there. The guide counts only while it is gw's own. */
function factoryPaths(f: Factory): string[] {
  const blueprints = join(f.root, "blueprints");
  return [
    "factory.yaml", ".gitignore", ...guideFiles(f.root),
    ...listClients(f).flatMap((c) => CLIENT_FILES.map((x) => `clients/${c}/${x}`)),
    ...(existsSync(blueprints) ? readdirSync(blueprints).filter((x) => /^[a-z0-9][a-z0-9-]*$/.test(x)).map((x) => `blueprints/${x}/${BLUEPRINT}`) : []),
  ];
}

interface Plays {
  /** Each with the milestone its files are from, and what stays in its folder. */
  plays: { ref: PlayRef; milestone: Milestone; stays: string[]; files: SavedFile[]; mayHoldKey: Record<string, string[]> }[];
  /** The plays that can't be saved whole, and why. One without a milestone can't be read at all. */
  held: { ref: PlayRef; milestone?: Milestone; why: string; next: string }[];
}

/** Every play that no stage is running, as gw would save it now. */
function wholePlays(f: Factory, git: FactoryGit): Plays {
  const out: Plays = { plays: [], held: [] };
  for (const ref of playDirs(f)) {
    let milestone: Milestone | undefined;
    try {
      const play = loadPlay(f, ref);
      if (play.status === "running") continue;
      milestone = milestoneOf(f, play);
      // Plays from before there was an index get their page now, so the commit is whole.
      writeIndexEntry(f, ref, (x) => isHeldBack(f, git, x));
      const files = ownFiles(f, git, ref);
      out.plays.push({ ref, milestone, stays: playFiles(git, ref).stays, files, mayHoldKey: mayHoldKeys(files) });
    } catch (e) {
      if (e instanceof SaveProblem && !(e instanceof HeldBack)) throw e;
      if (milestone) writeUnsavedEntry(f, ref);
      out.held.push({ ref, ...(milestone ? { milestone } : {}), why: (e as Error).message.split("\n")[0]!, next: `gw save ${refString(ref)}` });
    }
  }
  return out;
}

interface First extends Plays {
  files: SavedFile[];
  clients: string[];
  /** What is left out beside the plays in `held`. */
  notes: string[];
}

/** The factory as gw may put it in git the first time: its own files, and every play that can be saved. */
function firstFiles(f: Factory, git: FactoryGit): First {
  const all = wholePlays(f, git);
  const clients = listClients(f);
  const notes: string[] = [];
  const shared = clients.flatMap((c) => sharedFirst(f, git, c, new Set(all.held.flatMap((x) => (x.ref.client === c ? [refString(x.ref)] : []))), notes));
  return { ...all, files: [...all.plays.flatMap((x) => x.files), ...check(f, [...gather(git, factoryPaths(f)), ...shared])], clients, notes };
}

/** The files a client's plays share, without what a play that can't be saved put there. What can't be told apart stays here, and `notes` says so. */
function sharedFirst(f: Factory, git: FactoryGit, client: string, held: ReadonlySet<string>, notes: string[]): SavedFile[] {
  return sharedFiles().flatMap(([file, page]) => {
    const path = `clients/${client}/${file}`;
    const both = gather(git, [path, `clients/${client}/${page}`]);
    if (!held.size || !both.length) return both;
    const { others: items } = partOf(file, readText(join(git.root, path)), "");
    const problem = file === RECIPES_FILE ? readRecipesFile(join(git.root, path), f.root).problem : null;
    const from = (x: string): string | null => {
      try {
        const { play } = JSON.parse(x) as { play?: unknown };
        return typeof play === "string" && play.startsWith(`${client}/`) ? play : null;
      } catch {
        return null;
      }
    };
    const unknown = problem ? items.length : items.filter((x) => from(x) === null).length;
    if (unknown || problem) notes.push(`${problem ? path : `${count(unknown, "entry").replace("entrys", "entries")} of ${path}`} stays here: ${problem ?? "nothing says which play it is from"}, and ${[...held].join(", ")} can't be saved`);
    const keep = problem ? [] : items.filter((x) => from(x) !== null && !held.has(from(x)!));
    return keep.length === items.length && !problem ? both : keep.length ? mergeShared(f, client, file, page, keep, []) : [];
  });
}

/**
 * The first commit of a folder's repository that has none, on the branch that is checked out: what gw may commit, and
 * nothing else that lies there. False when there is a commit already or something is staged: that repository is a
 * person's to commit to.
 */
function firstCommitHere(git: FactoryGit, commit: string): boolean {
  const branch = git.headBranch();
  if (!branch || git.head() || (existsSync(git.index) && git.must("read what is staged", ["ls-files", "-z"], { env: { GIT_INDEX_FILE: git.index } }) !== "")) return false;
  git.setRef(branch, commit, null);
  git.must("read the commit", ["read-tree", commit], { env: { GIT_INDEX_FILE: git.index } });
  return true;
}

/** The same for a first commit GitHub has: this repository starts from it, and knows where it came from. */
function startHere(git: FactoryGit, commit: string, to: Remote): void {
  if (!firstCommitHere(git, commit) || git.setting("remote.origin.url")) return;
  git.setSetting("remote.origin.url", to.url);
  git.setSetting("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
}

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
    withGit(f.root, (git) => {
      if (git.head()) return;
      const first = firstFiles(next, git);
      const commit = commitTree(git, treeOf(git, first.files), [], "factory: the first commit");
      if (!firstCommitHere(git, commit)) throw new SaveProblem("something is staged in this repository and it has no commit yet, so gw left it alone. Make the first commit yourself", `git -C ${shellArg(git.root)} commit -m "factory: initial"`);
      for (const x of first.plays) recordFirst(f, x.ref, { ...x, commit });
      for (const x of first.held) recordHeldBack(f, x);
      first.notes.forEach(say);
      say(`Committed the factory's own files and ${count(first.plays.length, "play")}, on ${git.headBranch()!.replace("refs/heads/", "")}`);
    });
    return next;
  } catch (e) {
    throw asFactoryError(e);
  }
}

const count = (n: number, what: string) => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`;

/** The repository isn't on GitHub, or this account can't see it. */
export class NoSuchRepository extends FactoryError {
  constructor(readonly repository: string) {
    const name = repository.replace(/^github\.com\//, "");
    super(`The signed-in gh account can't see ${repository}, so nothing was chosen. If it doesn't exist yet, gw can create it as a private one.\nnext: gw save --to github --repo ${name} --create`);
  }
}

/** The person was shown what would be sent and hasn't said yes. */
export class NotAgreed extends FactoryError {}

/** What a person agrees to before the first thing is sent: what goes, where, and who can read it. */
export interface Sending {
  repository: string;
  /** It isn't there yet: gw makes it after the yes. */
  create: boolean;
  clients: string[];
  /** Sent at once: only into an empty repository. */
  now: { files: number; plays: number };
  /** Plays here now, each sent at its next milestone. */
  plays: number;
  /** The accounts GitHub lets read it, or null when it doesn't say. */
  readers: string[] | null;
  /** Files in plays' folders that Greenware didn't write, from the factory's root: they stay here. */
  stays: string[];
  /** Plays that can't be saved, and what else is left out for that, each as a line that says why. */
  notSaved: string[];
  /** Files that aren't the same here and on GitHub, when this folder's git log can't say who made GitHub's. */
  unsure: string[];
  /** Files that hold a value that only looks like a key, so gw doesn't refuse them. */
  mayHoldKey: string[];
}

function readersOf(to: Remote): string[] | null {
  const { value } = ghApi<{ login?: unknown }[]>(gh, to.host, `repos/${to.owner}/${to.name}/collaborators?per_page=100`);
  return Array.isArray(value) ? value.flatMap((x) => (typeof x.login === "string" ? [x.login] : [])) : null;
}

/** `Sending` as the lines a person reads before saying yes. */
export function sendingLines(s: Sending): string[] {
  const who = s.create ? `you, and whoever ${s.repository.split("/")[1]} lets read its private repositories` : s.readers === null ? "everyone GitHub gives access to it (gw couldn't list them)" : `${s.readers.slice(0, 8).map((x) => printable(x)).join(", ")}${s.readers.length > 8 ? ` and ${s.readers.length - 8} more` : ""}`;
  const some = `${s.clients.slice(0, 8).join(", ")}${s.clients.length > 8 ? ` and ${s.clients.length - 8} more` : ""}`;
  return [
    `Goes to:      ${s.repository}, private${s.create ? ". It isn't there yet: gw makes it" : ""}`,
    `Can read it:  ${who}`,
    s.now.files ? `Sent now:     ${count(s.now.files, "file")}: the factory's settings, ${s.clients.length ? `${count(s.clients.length, "client")} (${some})` : "no client yet"} and ${count(s.now.plays, "play")}` : `Sent now:     nothing${s.clients.length ? `. The clients here are ${some}` : ""}`,
    `From then on: every play, when its idea is accepted, at both gates and when it is published${s.now.files || !s.plays ? "" : ` (${count(s.plays, "play")} here now)`}`,
    "All clients share this one repository: whoever can read it reads every client's plays.",
    "A play's plan, spec.md, contract.json and golive.md can name the people and companies it reaches or leaves out, so those names go too.",
    "Only files Greenware writes are sent. Your other files in this folder stay here.",
    ...(s.stays.length ? [`Staying here, from plays' folders: ${s.stays.slice(0, 20).map((x) => printable(x)).join(", ")}${s.stays.length > 20 ? ` and ${s.stays.length - 20} more` : ""}`] : []),
    ...s.notSaved.map((x) => `Not sent:     ${x}`),
    ...(s.unsure.length ? [`Replaced there by what is here, at the next save: ${s.unsure.slice(0, 20).map((x) => printable(x)).join(", ")}${s.unsure.length > 20 ? ` and ${s.unsure.length - 20} more` : ""}. GitHub has another version of ${s.unsure.length === 1 ? "it" : "each"}, and this folder's git log doesn't say who made ${s.unsure.length === 1 ? "it" : "them"}. Say no if someone else may have, and compare them first.`] : []),
    ...(s.mayHoldKey.length ? [mayHoldKeyLine(s.mayHoldKey, true)] : []),
  ];
}

/**
 * Saves plays to a private repository from now on, once the person has seen what that sends and said yes. Until then
 * GitHub has nothing new and factory.yaml doesn't say anything: a closed terminal at the question chooses nothing.
 */
export async function chooseGitHub(f: Factory, repository: string, opts: { create?: boolean; agree: (s: Sending) => boolean | Promise<boolean> }, say: Say): Promise<Factory> {
  const saves = { to: "github", repository } as const;
  try {
    const [host, owner, name] = repository.split("/");
    const seen = ghApi<{ id?: unknown }>(gh, host!, `repos/${owner}/${name}`);
    const create = !seen.value && /HTTP 404|not found/i.test(`${seen.ran.err}${seen.ran.out}`);
    if (create && !opts.create) throw new NoSuchRepository(repository);
    if (!create) readRepository(gh, repository);
    ensureRepository(f, say);
    prepare(f, say);
    const { first, held, heldBack, sending } = withGit(f.root, (git) => {
      const to = create ? null : readRepository((a, o) => git.gh(a, o), repository);
      const first = to && fetchFrom(git, to).base !== null ? null : firstFiles(f, git);
      const plays = playDirs(f);
      const unsure = new Set<string>();
      if (to && !first) recognizeAll(f, git, to, (path) => (unsure.add(path), false), false);
      const stays = plays.flatMap((ref) => playFiles(git, ref).stays.map((p) => `plays/${refString(ref)}/${p}`));
      const now: Plays = first ?? wholePlays(f, git);
      const notSaved = [...now.held.map((x) => `${refString(x.ref)}: ${x.why}`), ...(first?.notes ?? [])];
      // What goes now, or, to a repository that has a factory, what the next saves send.
      const goes = first?.files ?? readyToCommit([...now.plays.flatMap((x) => x.files), ...gather(git, [...factoryPaths(f), ...listClients(f).flatMap((c) => sharedFiles().flat().map((x) => `clients/${c}/${x}`))])]).files;
      const held = mayHoldKeys(goes);
      return { first, held, heldBack: now.held, sending: { repository, create, clients: listClients(f), now: { files: first?.files.length ?? 0, plays: first?.plays.length ?? 0 }, plays: plays.length, readers: to && readersOf(to), stays, notSaved, unsure: [...unsure].sort(), mayHoldKey: Object.keys(held).sort() } satisfies Sending };
    });
    if (!(await opts.agree(sending))) throw new NotAgreed("Nothing was sent, and nothing was chosen.");
    if (create) {
      const made = gh(["repo", "create", repository, "--private"], { timeout: 30_000 });
      if (!made.ok) throw new SaveProblem(`GitHub didn't create ${repository}: ${said(made)}`);
      say(`Created ${repository}, private`);
    }
    // The person may have taken an hour to answer. The files are the ones they were shown, except factory.yaml: as it is
    // now, with the choice in it.
    const commit = withGit(f.root, (git) => {
      const to = readRepository((a, o) => git.gh(a, o), repository);
      const { base } = fetchFrom(git, to);
      if (!first) return recognizeAll(f, git, to, (path) => sending.unsure.includes(path)), null;
      if (base) throw new SaveProblem(`something was put in ${repository} while gw was asking, so nothing was sent`, `gw save --to github --repo ${owner}/${name}`);
      const files = check(f, first.files.map((x) => (x.path === "factory.yaml" ? { ...x, bytes: Buffer.from(withSaves(f, saves)) } : x)));
      // A commit of its own, on no other: this folder's history may hold what gw never looked at, and it stays here.
      const own = git.head();
      const commit = commitTree(git, treeOf(git, files), [], "factory: the first commit");
      // Written down before the push: GitHub may take it, and the connection drop or gw stop before it says so.
      writeJson(firstPath(f), { repository, commit });
      push(git, to, commit, to.defaultBranch);
      startHere(git, commit, to);
      recordSentFirst(f, git, first, commit, repository);
      say(`Sent ${count(files.length, "file")} to ${repository}`);
      if (own) say("This folder's own git history stays here: none of its commits were sent");
      return commit;
    });
    rememberRepository(f.root, repository);
    const next = setSaves(f, saves);
    namedStaying(next, sending.stays);
    for (const x of heldBack) recordHeldBack(next, x, repository);
    newlyMayHoldKey(next, held);
    // From here a milestone saves its play by itself. One that passed while gw was asking is in no commit yet.
    if (commit) for (const { ref } of first!.plays) noteMissedMilestone(next, ref, commit);
    return next;
  } catch (e) {
    throw asFactoryError(e);
  }
}

/** The first commit this computer sent to a repository, or was about to. */
const firstPath = (f: Factory) => join(savesDir(f), "first.json");
function firstSent(f: Factory, git: FactoryGit, to: Remote, base: string): string | null {
  try {
    const { repository, commit } = JSON.parse(readText(firstPath(f)) ?? "{}") as { repository?: unknown; commit?: unknown };
    return repository === to.repository && typeof commit === "string" && /^[0-9a-f]{40,64}$/.test(commit) && git.ref(commit) && git.isAncestor(commit, base) ? commit : null;
  } catch {
    return null;
  }
}

/** Notes what the first commit put on GitHub, so later saves know a change made there from their own. */
function recordSentFirst(f: Factory, git: FactoryGit, first: First, commit: string, repository: string): void {
  const at = treeAt(git, commit);
  const own = [...at];
  const known = (wrote: Record<string, string>) => ({ wrote, versions: Object.fromEntries(Object.entries(wrote).map(([k, v]) => [k, [v]])) });
  for (const x of first.plays) {
    recordFirst(f, x.ref, { ...x, commit }, repository);
    const play = refString(x.ref);
    const wrote = Object.fromEntries(own.filter(([p]) => p.startsWith(`plays/${play}/`) || p === indexPath(x.ref) || p === lessonsPath(x.ref) || sharedFiles().flat().some((s) => p === `clients/${x.ref.client}/${s}`)));
    writeJson(sentPath(f, x.ref), { play, repository, at: nowIso(), of: commit, pushed: commit, onMain: true, ...known({ ...wrote, ...sharedMarks(git, at, x.ref) }) } satisfies Sent);
  }
  const mine = factoryPaths(f);
  writeJson(filesPath(f), { play: FILES, repository, at: nowIso(), of: commit, pushed: commit, ...known(Object.fromEntries(own.filter(([p]) => mine.includes(p)))) } satisfies Sent);
}

/**
 * The repository has a factory already, most often this one: notes which of the files there are gw's own from here.
 * `told`: see `Seen`. Without `write` it only looks.
 */
function recognizeAll(f: Factory, git: FactoryGit, to: Remote, told: Seen["told"], write = true): void {
  const plays = playDirs(f);
  const { base, tips } = fetchFrom(git, to, plays.map(playBranch));
  if (!base) throw new SaveProblem(`${to.repository} was emptied while gw was asking, so nothing was chosen`, `gw save --to github --repo ${to.owner}/${to.name}`);
  const first = firstSent(f, git, to, base);
  if (first && write) startHere(git, first, to);
  const head = git.head();
  const side = (at: string) => ({ at, tree: treeAt(git, at) });
  const main = side(base);
  const same = { main, parted: main.tree, here: treeAt(git, head), behind: head !== null && git.isAncestor(head, base), sent: treeAt(git, first), told };
  const seen = (branch: string): Seen => {
    const tip = tips.get(branch);
    // As a save sees it: a branch the main branch holds already is over.
    if (!tip || git.isAncestor(tip, base)) return { ...same, branch: main };
    return { ...same, branch: side(tip), parted: treeAt(git, git.own(["merge-base", base, tip]).out.trim() || null) };
  };
  /** The files as a save would send them, by version. Nothing is sent here, so one a save would refuse is only left out. */
  const versionsOf = (paths: string[]) => {
    const files = readyToCommit(gather(git, paths)).files;
    return new Map(blobs(git, files).map((id, i) => [files[i]!.path, `100644 ${id}`]));
  };
  const at = { repository: to.repository, at: nowIso() };
  for (const ref of plays) {
    const pages = sharedFiles().map(([, page]) => `clients/${ref.client}/${page}`);
    const parts = new Map(sharedFiles().map(([file]) => [`clients/${ref.client}/${file}`, partOf(file, readText(join(git.root, "clients", ref.client, file)), refString(ref)).own]));
    const had = readSent(f, ref, to.repository);
    const known = recognizePlay(git, ref, seen(playBranch(ref)), versionsOf([...playFiles(git, ref).saved, indexPath(ref), lessonsPath(ref), ...pages]), parts, had ?? undefined);
    if (write && Object.keys(known.versions).length) writeJson(sentPath(f, ref), { play: refString(ref), of: "", ...at, ...had, ...known } satisfies Sent);
  }
  const mine = factoryPaths(f);
  const had = readSentAt(filesPath(f), FILES, to.repository);
  const known = recognize(git, seen(FILES_BRANCH), versionsOf(mine), (p) => mine.includes(p), had ? { wrote: had.wrote, versions: had.versions, ...(had.pending ? { pending: had.pending } : {}), ...(had.pushed ? { pushed: had.pushed } : {}) } : undefined);
  if (write) writeJson(filesPath(f), { play: FILES, of: "", ...at, ...known } satisfies Sent);
}

export interface SavedAll {
  saved: SaveRecord[];
  /** Plays left as they are, and why. */
  left: { play: string; why: string }[];
}

/** Saves every play that no stage is running. */
export function saveAll(f: Factory): SavedAll {
  const out: SavedAll = { saved: [], left: [] };
  for (const ref of playDirs(f)) {
    try {
      out.saved.push(saveNow(f, ref));
    } catch (e) {
      out.left.push({ play: refString(ref), why: (e as Error).message.split("\n")[0]! });
    }
  }
  return out;
}

const FILES_BRANCH = "greenware-files";
/** Where a play's name stands, for the factory's own files. */
const FILES = "the factory's files";
const filesPath = (f: Factory) => join(savesDir(f), "files.json");

export interface FilesSaved {
  branch: string;
  pullRequest?: PullRequest;
  unchanged: boolean;
  /** Files someone changed on GitHub, left there as they are. */
  left: string[];
  differs?: Record<string, Differs>;
  /** See `Sent`. */
  unsure?: string[];
  /** See `Sent`. */
  stillThere?: string[];
  /** See `mayHoldKeys`. */
  mayHoldKey?: Record<string, string[]>;
  /** Clients GitHub has and this folder doesn't. */
  onlyThere?: string[];
}

/** The factory's own files (settings, client context, blueprints) as they are now, on one branch with one pull request. `over`: see `Parcel`. */
export function saveFactoryFiles(f: Factory, over?: Readonly<Record<string, Differs>>): FilesSaved {
  const s = saveSettings(f);
  if (!s.to) throw new FactoryError("Nobody has chosen where plays are saved yet, so nothing was saved.\nnext: gw save --to github --repo <owner/name>");
  if (s.to === "github" && !s.chosenHere) throw new FactoryError(`factory.yaml names ${s.repository}, and nobody chose it on this computer.\nnext: gw save --to github --repo ${s.repository}`);
  const message = "factory: settings and client files";
  try {
    return withGit(f.root, (git) => {
      const files = check(f, gather(git, factoryPaths(f)));
      const held = mayHoldKeys(files);
      const keys = Object.keys(held).length ? { mayHoldKey: held } : {};
      if (s.to === "computer") {
        const saved = commitFiles(git, { branch: FILES_BRANCH, base: git.head(), message, files: () => files });
        return { branch: FILES_BRANCH, unchanged: saved.onMain, left: [], ...keys };
      }
      const to = readRepository((a, o) => git.gh(a, o), s.repository!);
      const had = readSentAt(filesPath(f), FILES, s.repository!) ?? { wrote: {}, versions: {} };
      // A file that is here and not among them (a guide the person made their own) isn't one to take away there.
      const theirs = (p: string) => !files.some((x) => x.path === p) && existsSync(join(f.root, p));
      const without = <T,>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([p]) => !theirs(p)));
      const only = <T,>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([p]) => theirs(p)));
      const keep = (k: Known) => writeJson(filesPath(f), { play: FILES, repository: s.repository!, at: nowIso(), of: "", ...k, wrote: { ...only(had.wrote), ...k.wrote }, versions: { ...only(had.versions), ...k.versions } } satisfies Sent);
      const mine = new Set(factoryPaths(f));
      const snapshot = treeAt(git, commitTree(git, treeOf(git, files), [], message));
      const d = deliver(f, git, to, { branch: FILES_BRANCH, message, files: snapshot, out: (paths) => ignored(git, paths.filter((x) => mine.has(x))), known: { ...had, wrote: without(had.wrote), versions: without(had.versions) }, asked: true, ...(over ? { over } : {}) }, keep);
      keep(d.known);
      const here = existsSync(join(f.root, "clients")) ? readdirSync(join(f.root, "clients")) : [];
      const onlyThere = [...new Set([...d.there.keys()].flatMap((p) => /^(?:clients|plays)\/([^/]+)\/./.exec(p)?.[1] ?? []))].filter((x) => !here.includes(x)).sort();
      const also = { ...(d.unsure.length ? { unsure: d.unsure } : {}), ...(d.stillThere.length ? { stillThere: d.stillThere } : {}), ...(onlyThere.length ? { onlyThere } : {}), ...keys };
      if (d.onMain) return { branch: FILES_BRANCH, unchanged: true, left: d.left, differs: d.differs, ...also };
      const pr = pullRequest(git, to, FILES_BRANCH, { title: "Factory settings and client files", body: "The factory's own files as they are on the computer that runs it: `factory.yaml`, the guide for agents, blueprints, and each client's context, standards, decisions and answers. Plays have pull requests of their own.\n\nGreenware opened this pull request because a person ran `gw save --files`. It never merges it.\n" });
      return { branch: FILES_BRANCH, pullRequest: pr, unchanged: false, left: d.left, differs: d.differs, ...also };
    });
  } catch (e) {
    throw asFactoryError(e);
  }
}
