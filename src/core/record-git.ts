/**
 * Plays saved to git by gw itself (ORCHID-753). When a play passes a milestone (its idea accepted, Gate A, Gate B,
 * published and documented), the files it has then are put in git on this computer, in well under a second:
 *
 * - saved on this computer only: a commit on the play's own branch, `greenware/<client>/<play>`;
 * - saved to GitHub: a commit that holds the play's files and nothing else, with no history (`refs/greenware/saves/…`).
 *   A process of its own then sends it (send-save.ts), so an approval never waits on GitHub, and the next stage may
 *   already be writing.
 *
 * It is made beside the person's work, never in it: their branch, files and staged changes stay as they are. The play
 * holds its run lease meanwhile, so no stage runs. A save that fails is written down, shown in the inbox and tried again
 * at the next milestone; it never stops the play.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { decided } from "../cli/git-asked.ts";
import { mayHoldKeys, readyToCommit } from "../cli/private-files.ts";
import { writeArtifact } from "./artifacts.ts";
import { AUDIENCES_MD, readRecipesFile, RECIPES_FILE, recipesWayOut } from "./audience-recipes.ts";
import { type Factory, FactoryError, stateDir } from "./factory.ts";
import { nowIso, readText, writeJson } from "./fsutil.ts";
import { gateArtifacts, loadApproval } from "./gates.ts";
import { readFactorySecret } from "./integrity.ts";
import { leaseExpiry, PlayBusyError, readLease, withPlayLease } from "./lease.ts";
import { againCommand, writerOf } from "./missing-files.ts";
import { neededFiles } from "./needed-files.ts";
import { alreadyQuoted, lessonsPage, lessonsPath, recordNextTime } from "./next-time.ts";
import { pipelineFor, stageDef } from "./pipeline.ts";
import { playFileKind } from "./play-files.ts";
import { indexPath, pullRequestBody, pullRequestTitle, writeIndexEntry } from "./play-card.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, playDirs, refString } from "./play.ts";
import { hidePrivate } from "./private-data.ts";
import { printable, shellArg } from "./printable.ts";
import { oneLine } from "./reasons.ts";
import { FactoryGit, SaveProblem } from "./safe-git.ts";
import { asSaved, ignoredBy, keptOutIn, keptOutOf } from "./saved-view.ts";
import { Contract, FactoryConfig, type PlayState } from "./schemas.ts";
import { mergeShared, recordedHere, sendLater, sendSave, signedHere } from "./send-save.ts";

export type Milestone = "idea" | "gate_a" | "gate_b" | "done" | "retired";

const MILESTONE_WORDS: Record<Milestone, string> = { idea: "idea accepted", gate_a: "Gate A approved", gate_b: "Gate B approved", done: "published and documented", retired: "retired" };

export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
}

/** What the last save of a play put in git on this computer. Kept in .greenware/saves/, which git never has. */
interface Kept {
  play: string;
  milestone: Milestone;
  at: string;
  /** Where it was to be saved then. */
  to: "computer" | "github";
  branch: string;
  /** Set while the save runs: one that is still here with nobody running the play was cut short. */
  saving?: true;
  /** The commit it made: on the branch (computer), or the play's files alone (GitHub). */
  commit?: string;
  repository?: string;
  /** What GitHub gets to read beside the files. */
  message?: string;
  title?: string;
  body?: string;
  /** The branch that is checked out holds all of it. */
  onMain?: true;
  /** Files in the play's folder that Greenware didn't write, from that folder: they stay there. */
  stays?: string[];
  /** Why the client's audience-recipes.json is left out of the save, when gw can't trust the one here. */
  recipesOut?: string;
  /** Files of the play that .gitignore kept out of this save, from the factory's root. */
  out?: string[];
  /** Those of them that the branch on this computer has from before. */
  stillThere?: string[];
  /** Files of this save that hold a value that only looks like a key, with a hash of each value: `mayHoldKeys`. */
  mayHoldKey?: Record<string, string[]>;
  problem?: string;
  next?: string;
}

/** What gw knows of its own files on GitHub, so it never takes one for a change a person made there. */
export interface Known {
  /** Per file, the version GitHub took last; for a file plays share, this play's part of it. */
  wrote: Record<string, string>;
  /** Per file, every version of gw's that GitHub took, the newest last. "" is one gw took out. */
  versions: Record<string, string[]>;
  /** Written down before a push, and gone once GitHub has said yes: the connection may drop after GitHub took it. */
  pending?: { commit: string } & Pick<Known, "wrote" | "versions">;
  /** The last commit GitHub said yes to. */
  pushed?: string;
}

/** A file that is left as someone changed it on GitHub, as `<mode> <id>` there and here; "" where it isn't. */
export interface Differs {
  there: string;
  mine: string;
}

/** What GitHub has of it. Written only by the process that sends (send-save.ts), so neither overwrites the other. */
export interface Sent extends Known {
  play: string;
  repository: string;
  at: string;
  /** The commit of `Kept` this was about. */
  of: string;
  pullRequest?: PullRequest;
  /** The main branch on GitHub holds all of it. */
  onMain?: true;
  /** Files someone changed on GitHub: left there as they are, and out of the save. */
  left?: string[];
  differs?: Record<string, Differs>;
  /** Shared files where this play's newer recipe took the place of another play's. */
  replaced?: string[];
  /** Files whose version on GitHub made way for this one, when the folder's git log can't say who made it. */
  unsure?: string[];
  /** Files .gitignore keeps out of the save, and GitHub has from before: they stay there as they are. */
  stillThere?: string[];
  /** Pushed, and its pull request isn't done yet. */
  sending?: true;
  problem?: string;
  next?: string;
}

/** Both, as a person sees them. */
export interface SaveRecord extends Omit<Kept, "saving" | "message" | "title" | "body" | "mayHoldKey" | "out"> {
  mayHoldKey?: string[];
  pushed?: string;
  /** GitHub has the play from an earlier save, and not what is here now. */
  behind?: true;
  pullRequest?: PullRequest;
  left?: string[];
  replaced?: string[];
  unsure?: string[];
  /** Kept on this computer, and on its way to GitHub. Or being saved at this moment. */
  waiting?: true;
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
  try {
    remember(f.root, { offeredAt: nowIso() });
  } catch {
    return null; // where that can't be written down it would be offered every time, and no command fails over an offer
  }
  return "New: gw can save every play, and what it taught, to a private GitHub repository with pull requests, or to git on this computer only. Choose with gw save.";
}

// ---------------------------------------------------------------- what the last save did

export const playBranch = (ref: PlayRef): string => `greenware/${ref.client}/${ref.id}`;
export const savesDir = (f: Factory): string => join(f.root, ".greenware", "saves");
const keptPath = (f: Factory, ref: PlayRef) => join(savesDir(f), `${ref.client}--${ref.id}.json`);
export const sentPath = (f: Factory, ref: PlayRef): string => join(savesDir(f), `${ref.client}--${ref.id}.sent.json`);
/** Held while a play is sent. Not a play: no play's id has a dot. */
export const sendLock = (ref: PlayRef): PlayRef => ({ client: ref.client, id: `${ref.id}.send` });

function readJson<T extends { play: string }>(path: string, play: string): T | null {
  try {
    const v = JSON.parse(readText(path) ?? "null") as T | null;
    return v && typeof v === "object" && v.play === play ? v : null;
  } catch {
    return null;
  }
}

export const readKept = (f: Factory, ref: PlayRef): Kept | null => readJson<Kept>(keptPath(f, ref), refString(ref));

/** What the repository that is chosen now has of the play. */
export const readSent = (f: Factory, ref: PlayRef, repository: string | undefined): Sent | null => readSentAt(sentPath(f, ref), refString(ref), repository);

export function readSentAt(path: string, play: string, repository: string | undefined): Sent | null {
  const s = readJson<Sent>(path, play);
  return s && s.repository === repository ? { ...s, wrote: s.wrote ?? {}, versions: s.versions ?? {} } : null;
}

const held = (f: Factory, ref: PlayRef): boolean => {
  const lease = readLease(f, ref);
  return lease !== null && leaseExpiry(lease) === null;
};
/** How long after a save the process that sends it may take to start. */
const STARTS_MS = 30_000;

export function readSave(f: Factory, ref: PlayRef): SaveRecord | null {
  const kept = readKept(f, ref);
  if (!kept) return null;
  const { saving, message: _, title: __, body: ___, out: _o, mayHoldKey, ...own } = kept;
  const rec: SaveRecord = { ...own, ...(mayHoldKey ? { mayHoldKey: Object.keys(mayHoldKey) } : {}) };
  const again = `gw save ${refString(ref)}`;
  // Whoever saves holds the play. Only when nobody does was it cut short: a closed terminal, a computer that went off.
  if (saving) return held(f, ref) ? { ...rec, waiting: true } : { ...rec, problem: "the last save was cut short", next: again };
  const sent = rec.to === "github" ? readSent(f, ref, rec.repository) : null;
  const behind = Object.keys(sent?.wrote ?? {}).length ? { behind: true as const } : {};
  if (rec.to === "github" && rec.problem) return { ...rec, ...behind };
  if (rec.to !== "github" || !rec.commit) return rec;
  const { pushed, pullRequest, onMain, left, replaced, unsure, stillThere, problem, next, sending } = sent ?? {};
  const known = { ...rec, ...(pushed ? { pushed } : {}), ...(pullRequest ? { pullRequest } : {}) };
  if (sent?.of === rec.commit && !sending) return { ...known, ...(onMain ? { onMain } : {}), ...(left?.length ? { left } : {}), ...(replaced ? { replaced } : {}), ...(unsure ? { unsure } : {}), ...(stillThere ? { stillThere } : {}), ...(problem ? { ...behind, problem, next } : {}) };
  if (held(f, sendLock(ref)) || (!sending && Date.now() - Date.parse(rec.at) < STARTS_MS)) return { ...known, waiting: true };
  return { ...known, ...behind, problem: "sending it to GitHub was cut short", next: again };
}

/** Plays whose last save didn't get all the way, or left a file as it is on GitHub, for the inbox. None while saving is off. */
export function unsaved(f: Factory, client?: string): SaveRecord[] {
  if (!f.config.saves) return [];
  return playDirs(f, client).flatMap((ref) => {
    const r = readSave(f, ref);
    return r?.problem || r?.left || r?.recipesOut ? [r] : [];
  });
}

const named = (paths: readonly string[], most = 3) => `${paths.slice(0, most).map((x) => printable(x)).join(", ")}${paths.length > most ? ` and ${paths.length - most} more` : ""}`;
export const leftLine = (left: readonly string[]): string => `someone changed ${named(left)} on GitHub, so gw left ${left.length === 1 ? "that file" : "those files"} as ${left.length === 1 ? "it is" : "they are"} there`;

export const recipesOutLine = (r: Pick<SaveRecord, "play" | "recipesOut">): string => {
  return `clients/${r.play.split("/")[0]}/${RECIPES_FILE} was left out, because ${r.recipesOut}. ${recipesWayOut(r.recipesOut!)}`;
};

export const unsureLine = (files: readonly string[]): string => `What is here took the place of GitHub's ${named(files, 10)}, and this folder's git log doesn't say who made ${files.length === 1 ? "that version" : "those versions"}: if someone else works there, look at the changes on GitHub`;

export const onlyThereLine = (clients: readonly string[]): string => `Still on GitHub, and not in this folder: ${clients.length === 1 ? "client" : "clients"} ${named(clients, 10)}. What is there stays: if ${clients.length === 1 ? "it has" : "they have"} to go, delete ${clients.length === 1 ? "its" : "their"} folders under clients/, plays/ and index/ on GitHub`;

/**
 * A save takes no file away because .gitignore names it: it would leave the branch, and the next `git pull` after the
 * merge would delete the person's own copy. So that is theirs to do, knowing it.
 */
export const stillThereLine = (r: Pick<SaveRecord, "to" | "branch" | "stillThere">): string => {
  const [it, was] = r.stillThere!.length === 1 ? ["it", "it was"] : ["them", "they were"];
  const where = r.to === "github" ? "on GitHub" : "in git on this computer";
  return `Still ${where}: ${named(r.stillThere!, 20)}. .gitignore keeps ${it} out of saves, and gw takes nothing away, so ${it === "it" ? "it stays" : "they stay"} there as ${was} when last saved. To take ${it} out, copy ${it} to another folder first, then delete ${it} ${r.to === "github" ? `on GitHub, on branch ${r.branch} and on the main branch if ${it === "it" ? "it is" : "they are"} there` : `from branch ${r.branch}, and from yours if you merged it`}: ${r.to === "github" ? "the next git pull" : "the next merge or checkout of that branch"} deletes the copy in this folder too`;
};

/** The command that shows how GitHub's copy differs, and puts this computer's there after a yes. */
export const useMine = (play: string): string => `gw save ${play} --use-mine`;

/** Said with every save that didn't reach GitHub when an earlier one did. */
const BEHIND = "GitHub has this play as it was at an earlier save: don't carry on with it on another computer before a save gets through, because Build there would make a second workflow in Clay";

/** One line for a person: where the play is saved, or why it isn't yet. */
export function saveLine(r: SaveRecord): string {
  const pr = r.pullRequest && `pull request ${r.pullRequest.url}${r.pullRequest.state === "open" ? "" : `, ${r.pullRequest.state}`}`;
  // After its last milestone nothing saves a play but the person.
  const finished = r.milestone === "done" || r.milestone === "retired";
  const after = finished
    ? `${r.commit ? "It is kept in git on this computer. " : ""}This play is finished, so gw doesn't try again by itself: gw save ${r.play}`
    : `${r.commit ? "It is kept in git on this computer, and gw" : "The play goes on; gw"} tries again at its next milestone`;
  if (r.problem) return `Not saved${r.to === "github" && r.commit ? " to GitHub" : ""} yet: ${r.problem}. ${after}${r.behind ? `. ${BEHIND}` : ""}`;
  if (r.waiting) return r.commit ? `Saved on this computer, and on its way to GitHub: ${pr ?? `${r.repository}, branch ${r.branch}`}` : "Being saved now";
  const where = pr ?? (r.onMain ? "in the main branch" : r.to === "github" ? `branch ${r.branch} in ${r.repository}` : `git branch ${r.branch} on this computer`);
  const took = r.replaced ? `. An audience this play recorded later took the place of another play's in ${named(r.replaced)}` : "";
  const more = `${r.recipesOut ? `. But ${recipesOutLine(r)}` : ""}${r.unsure ? `. ${unsureLine(r.unsure)}` : ""}${r.stillThere ? `. ${stillThereLine(r)}` : ""}`;
  return `Saved: ${where}${took}${more}${r.left ? `. But ${leftLine(r.left)}. To compare them and use this computer's: ${useMine(r.play)}` : ""}`;
}

/** What a person was told already, in .greenware/saves/told.json. Null when it can't be kept, so nothing is said over and over. */
function untold(f: Factory, now: Record<string, string>): string[] | null {
  const path = join(savesDir(f), "told.json");
  let told: Record<string, string> = {};
  try {
    told = JSON.parse(readText(path) ?? "{}") as Record<string, string>;
  } catch {
    /* told again, at worst */
  }
  const news = Object.keys(now).filter((k) => told[k] !== now[k]);
  if (!news.length) return [];
  try {
    writeJson(path, { ...told, ...now });
  } catch {
    return null; // a folder nothing can be written to: the inbox still lists what failed
  }
  return news;
}

/**
 * Saves that didn't reach GitHub, left a file there or took another play's audience over, since a person was last told. The process that sends has no terminal, so
 * the next command says it, once.
 */
export function newlyNotSent(f: Factory): string[] {
  if (f.config.saves?.to !== "github") return [];
  const all = new Map(playDirs(f).flatMap((ref) => {
    const r = readSave(f, ref);
    return r?.commit && (r.problem || r.left || r.replaced || r.unsure || r.recipesOut) ? [[r.play, r] as const] : [];
  }));
  const news = untold(f, Object.fromEntries([...all].map(([play, r]) => [play, `${r.commit} ${r.problem ?? [...(r.left ?? []), ...(r.replaced ?? []), ...(r.unsure ?? []), ...(r.recipesOut ? [r.recipesOut] : [])].join()}`])));
  return (news ?? []).map((play) => `${play}  ${saveLine(all.get(play)!)}`);
}

/** Files in plays' folders that no save takes, because Greenware didn't write them. Each is named once. */
export function newlyStaying(f: Factory): string[] {
  if (!f.config.saves) return [];
  const all = playDirs(f).flatMap((ref) => (readKept(f, ref)?.stays ?? []).map((x) => [`stays ${refString(ref)}/${x}`, refString(ref), x] as const));
  const news = new Set(untold(f, Object.fromEntries(all.map(([key]) => [key, "named"]))) ?? []);
  return [...new Set(all.map(([, play]) => play))].flatMap((play) => {
    const files = all.filter(([key, p]) => p === play && news.has(key)).map(([, , x]) => x);
    return files.length ? [`${play}  ${staysLine(files)}`] : [];
  });
}

/** Files .gitignore names that git has from before. Each is named once. */
export function newlyStillThere(f: Factory): string[] {
  if (!f.config.saves) return [];
  return playDirs(f).flatMap((ref) => {
    const r = readSave(f, ref);
    if (!r?.stillThere) return [];
    const key = (x: string) => `still there ${r.to} ${refString(ref)} ${x}`;
    const news = new Set(untold(f, Object.fromEntries(r.stillThere.map((x) => [key(x), "named"]))) ?? []);
    const files = r.stillThere.filter((x) => news.has(key(x)));
    return files.length ? [`${r.play}  ${stillThereLine({ ...r, stillThere: files })}`] : [];
  });
}

/** Which of these files (`mayHoldKeys`) a person hasn't been told of, each once per value. Noted as told from here on; where nothing can be noted, all of them. */
export function newlyMayHoldKey(f: Factory, all: Readonly<Record<string, string[]>>): string[] {
  const keys = (path: string) => all[path]!.map((hash) => `key ${path} ${hash}`);
  const news = untold(f, Object.fromEntries(Object.keys(all).flatMap(keys).map((k) => [k, "named"])));
  return Object.keys(all).filter((path) => !news || keys(path).some((k) => news.includes(k)));
}

/** Files saves have put in git that hold what may be a key. Said once, by the command that saved them or the next one. */
export function savedMayHoldKey(f: Factory): string[] {
  if (!f.config.saves) return [];
  return playDirs(f).flatMap((ref) => {
    const files = newlyMayHoldKey(f, readKept(f, ref)?.mayHoldKey ?? {});
    return files.length ? [`${refString(ref)}  ${mayHoldKeyLine(files)}`] : [];
  });
}

/** The same for one play before its next stage starts, which may take minutes: a new idea is saved, and sent, as soon as it does. */
export function willMayHoldKey(f: Factory, ref: PlayRef): string[] {
  if (!currentSaves(f).config.saves) return [];
  try {
    const all = { ...readKept(f, ref)?.mayHoldKey };
    if (!loadPlay(f, ref).attempts.length) {
      writeIndexEntry(f, ref);
      const idea = [...["idea.md", "state.json", "events.jsonl"].map((x) => `plays/${refString(ref)}/${x}`), indexPath(ref)];
      Object.assign(all, mayHoldKeys(readyToCommit(idea.map((path) => ({ path, bytes: readFileSync(join(f.root, path)) }))).files));
    }
    const files = newlyMayHoldKey(f, all);
    return files.length ? [`${refString(ref)}  ${mayHoldKeyLine(files)}`] : [];
  } catch {
    return []; // a file that can't be read: the save says so
  }
}

/** Names every file, however many: each is noted as told. */
export const mayHoldKeyLine = (files: readonly string[], beforeYes = false): string => `${files.length === 1 ? "This" : "These"} may hold a key: check ${files.length === 1 ? "it" : "them"}${beforeYes ? " before you say yes" : ""} (${named(files, files.length)})`;

/** Whether a person has been shown exactly these differences before. Noted as shown from here on. */
export function shownBefore(f: Factory, what: string, all: Record<string, Differs>): boolean {
  return untold(f, Object.fromEntries(Object.entries(all).map(([path, x]) => [`differs ${what} ${path}`, `${x.there} ${x.mine}`])))?.length === 0;
}

/** Notes files of plays' folders, from the factory's root, as named to a person already: at the question, before the yes. */
export function namedStaying(f: Factory, paths: readonly string[]): void {
  untold(f, Object.fromEntries(paths.map((x) => [`stays ${x.replace(/^plays\//, "")}`, "named"])));
}

export const staysLine = (files: readonly string[]): string => `Not saved, because Greenware didn't write ${files.length === 1 ? "it" : "them"}: ${named(files, 20)}. ${files.length === 1 ? "It stays" : "They stay"} in the play's folder`;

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

/** What a play's folder holds: the files gw saves, and the ones it leaves because Greenware didn't write them. From the factory's root. */
export function playFiles(git: FactoryGit, ref: PlayRef): { saved: string[]; stays: string[] } {
  const dir = `plays/${refString(ref)}`;
  const found: string[] = [];
  walk(git.root, dir, found, found);
  const of = (kind: ReturnType<typeof playFileKind>) => found.map((p) => p.slice(dir.length + 1)).filter((p) => playFileKind(p) === kind);
  // One the person keeps out of git already is no news to them.
  const loose = of("loose");
  const rules = loose.length ? decided(git.root, loose.map((p) => `${dir}/${p}`), git.privateDir) : null;
  return { saved: of("saved").map((p) => `${dir}/${p}`), stays: loose.filter((p) => !ignoredBy(rules, `${dir}/${p}`)) };
}

/** Which of these paths .gitignore keeps out of a save. */
export function ignored(git: FactoryGit, paths: readonly string[]): Set<string> {
  const out = keptOutOf(git.root, paths, git.privateDir);
  if (!out) throw new SaveProblem("git couldn't say which files .gitignore keeps out");
  return out;
}

/** Which of these paths a save of this play leaves out: what .gitignore names, and gw's own files that quote it already. */
export function leftOut(f: Factory, git: FactoryGit, ref: PlayRef, paths: readonly string[]): Set<string> {
  const out = ignored(git, paths);
  const quoted = alreadyQuoted(f, ref);
  for (const p of paths) if (quoted.includes(p)) out.add(p);
  return out;
}

/**
 * Verify's evidence stands in contract.json too, next to each assertion, for people to read. Where verification.json is
 * kept out of git that copy goes, for good; the verdicts stay, and no gate is bound to either.
 */
function dropCopiedEvidence(f: Factory, ref: PlayRef): void {
  const dir = playDir(f, ref);
  const text = readText(join(dir, "contract.json"));
  if (!text?.includes('"verdictEvidence"')) return;
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    return; // sent as it is, or refused, like any file
  }
  const contract = Contract.safeParse(raw);
  if (!contract.success || !keptOutIn(f, ref, ["verification.json"]).length) return;
  writeArtifact(dir, "contract.json", { ...contract.data, assertions: contract.data.assertions.map(({ verdictEvidence: _, ...a }) => a) });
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
  const out = ignored(git, found);
  const kept = (path: string) => !out.has(path);
  const link = links.find(kept);
  if (link) throw new SaveProblem(`${printable(link)} ${NOT_ITS_OWN}`);
  return files.filter(kept).map((path) => ({ path, bytes: readFileSync(join(git.root, path)) }));
}

/** The same files, once none holds a login, a key, contacts or rows of data. Throws naming the file that does. `older` says whether git has the file from before. */
export function check(f: Factory, files: readonly SavedFile[], older: (path: string) => boolean = () => false): SavedFile[] {
  const { files: ready, refused } = readyToCommit(files);
  const secret = readFactorySecret(f.root)?.toString("hex");
  const signing = secret ? ready.find((x) => x.bytes.includes(secret)) : undefined;
  if (signing) refused.unshift({ path: signing.path, why: "holds this factory's signing secret" });
  if (!refused.length) return ready;
  const [first, ...rest] = refused;
  const more = rest.length ? ` (${rest.length} more: ${rest.slice(0, 3).map((x) => printable(x.path)).join(", ")}${rest.length > 3 ? ", …" : ""})` : "";
  throw new SaveProblem(`${printable(first!.path)} ${first!.why}, and gw doesn't put that in git${more}. ${wayOut(f, first!)}${older(first!.path) ? ". The version of it that git has is an older one, from the last save" : ""}`);
}

/** Files a play can't go on without that core/needed-files.ts doesn't count: what gw signs, and what it runs on. */
const RUNS_ON = new Set(["state.json", "setup.json", "events.jsonl", "idea.md", "approvals/A.json", "approvals/B.json"]);

/**
 * What a person does about a file that isn't let into git. Keeping it out with .gitignore is said only of one that no
 * gate or stage needs: another computer would have the play without it. One a gate has read already can't be changed by
 * hand either, so the stage that wrote it writes it again.
 */
function wayOut(f: Factory, x: { path: string; why: string }): string {
  const [, client, id, file] = /^plays\/([^/]+)\/([^/]+)\/(.+)$/.exec(x.path) ?? [];
  let play: PlayState | null = null;
  try {
    play = client && id ? loadPlay(f, { client, id }) : null;
  } catch {
    /* said without what the play knows */
  }
  const byHand = /in its name$/.test(x.why) ? "Rename it" : `Take it out of the ${/^isn't plain text|^is too large/.test(x.why) ? "folder" : "file"}`;
  if (!play || !file) return `${byHand}, or add the file to .gitignore`;
  if (!neededFiles(play.deliverable).has(file) && !RUNS_ON.has(file)) return `${byHand}, or add the file to .gitignore`;
  const writer = writerOf(play.deliverable, file);
  const order = pipelineFor(play.deliverable);
  const at = order.findIndex((s) => s.id === play.stage);
  const gate = (["A", "B"] as const).find((g) => gateArtifacts(play.deliverable, g).some((y) => y.replace(/\?$/, "") === file));
  // The report is checked against its hash from Verify on, the plan's files from Gate A's approval on.
  const stop = play.status === "ready" || play.status === "running" ? `stop the play (gw stop ${refString(play)} --comment "write ${file} again") and run ` : "";
  const signed = /^approvals\/([AB])\.json$/.exec(file)?.[1] ?? (file === "setup.json" ? "A" : null);
  if (signed && play.status !== "done" && play.status !== "retired") return `This file is the record of Gate ${signed}'s approval, so changing it by hand would undo that. Approve the gate again, without them in your words: ${stop}${againCommand(play, signed === "A" && order.some((s) => s.id === "plan") ? "plan" : signed === "A" ? "spec" : "build", `write ${file} again without names, addresses, phone numbers and keys`)}`;
  const read = gate && (gate === "B" || at > order.findIndex((s) => s.gate === "A"));
  if (!read || !writer || play.status === "done" || play.status === "retired") return `${byHand}. The play needs this file, so don't keep it out with .gitignore`;
  const again = againCommand(play, writer, `write ${file} again without names, addresses, phone numbers and keys`);
  // Past Gate A, going back starts at Plan: the stages before it run again only for a file that is gone.
  const stages = order.map((s) => s.id);
  const first = play.stage !== "gate_a" && stages.indexOf(writer) < stages.indexOf("plan") ? `delete the file, then ` : "";
  return `Gate ${gate} covers this file, so changing it by hand or keeping it out with .gitignore would stop the play. Have ${stageDef(writer, play.deliverable).title} write it again: ${first}${stop}${again}`;
}

/** Lines of answers.jsonl, or recipes of audience-recipes.json, each as one text, split into this play's and everyone else's. */
export function partOf(file: string, text: string | null, play: string): { own: string[]; others: string[] } {
  const out: { own: string[]; others: string[] } = { own: [], others: [] };
  if (!text) return out;
  const playIn = (item: string): unknown => {
    try {
      return (JSON.parse(item) as { play?: unknown }).play;
    } catch {
      return null;
    }
  };
  const items = file === RECIPES_FILE ? recipesIn(text) : text.split("\n").filter((l) => l.trim());
  for (const x of items) out[playIn(x) === play ? "own" : "others"].push(x);
  return out;
}

function recipesIn(text: string): string[] {
  try {
    const { recipes } = JSON.parse(text) as { recipes?: unknown };
    return Array.isArray(recipes) ? recipes.map((r) => JSON.stringify(r)) : [];
  } catch {
    return [];
  }
}

/** The client's files that every play adds to at Gate B, each with the page gw writes from it. */
export const sharedFiles = () => [["answers.jsonl", "answers.md"], [RECIPES_FILE, AUDIENCES_MD]] as const; // asked for when used: these modules import each other

/** The play's own files: those of its folder that Greenware writes, its page in the index and, once accepted at Gate B, its lessons as they were accepted. */
function ownFiles(f: Factory, git: FactoryGit, ref: PlayRef): SavedFile[] {
  const out = leftOut(f, git, ref, [lessonsPath(ref), `plays/${refString(ref)}/next-time.json`]);
  return [...gather(git, [...playFiles(git, ref).saved, indexPath(ref)]), ...lessonsFile(f, ref)].filter((x) => !out.has(x.path));
}

export function lessonsFile(f: Factory, ref: PlayRef): SavedFile[] {
  const text = lessonsPage(f, ref);
  return text === null ? [] : [{ path: lessonsPath(ref), bytes: Buffer.from(text) }];
}

// ---------------------------------------------------------------- one commit on this computer

/** Every commit gw makes by itself ends with this line, which is how it tells its own from a person's. */
const SIGNATURE = "Saved-by: Greenware";

export function commitTree(git: FactoryGit, tree: string, parents: readonly string[], message: string): string {
  const who = git.person();
  if (!who) throw new SaveProblem("git has no name and email for you", 'git config --global user.name "<your name>" && git config --global user.email "<your email>"');
  const env = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email };
  return git.must("commit the files", ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: `${message}\n\n${SIGNATURE}\n`, env }).trim();
}

/** A tree of these files and nothing else. */
export function treeOf(git: FactoryGit, files: readonly SavedFile[]): string {
  git.must("start an index", ["read-tree", "--empty"]);
  const ids = blobs(git, files);
  git.must("list the files", ["update-index", "-z", "--index-info"], { input: files.map((x, i) => `100644 ${ids[i]}\t${x.path}\0`).join("") });
  return git.must("write the files", ["write-tree"]).trim();
}

/** All commits in `tip` and not in `base` say they are gw's. Only for branches that stay on this computer: anyone can write that line. */
function onlyGws(git: FactoryGit, tip: string, base: string): boolean {
  const log = git.must("read the branch's history", ["log", "--format=%B%x00", tip, "--not", base, "--"]);
  return log.split("\0").filter((x) => x.trim()).every((x) => x.trimEnd().endsWith(SIGNATURE));
}

export interface CommitPlan {
  branch: string;
  /** The main branch the commit goes on top of. */
  base: string | null;
  message: string;
  /** A folder whose files this commit owns whole: one of its files that isn't on disk any more is taken out, unless .gitignore keeps it out of the save. */
  owns?: string;
  /** What the commit holds, given the commit it starts from. */
  files: (start: string | null) => SavedFile[];
}

/** The files a play's save writes: its own, its page, its lessons, and the ones its client's plays share. */
const writes = (ref: PlayRef, own: readonly string[]): string[] => [...own, indexPath(ref), lessonsPath(ref), ...sharedFiles().flat().map((x) => `clients/${ref.client}/${x}`)];

/**
 * Commits the plan's files on a branch of this computer, on top of the branch that is checked out, without touching the
 * person's branch, index or files. When theirs has moved on, the new commit joins the two. Commits on it that aren't gw's
 * are kept. A branch made here is never sent anywhere: it stands on the person's own history, which gw never looked at.
 */
export function commitFiles(git: FactoryGit, plan: CommitPlan): { commit: string | null; onMain: boolean } {
  const name = `refs/heads/${plan.branch}`;
  if (git.headBranch() === name) throw new SaveProblem(`${plan.branch} is the branch you have checked out, and gw doesn't commit under your hands`, `git -C ${shellArg(git.root)} switch main`);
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
  const absent = start && plan.owns ? git.must("list the branch's files", ["ls-tree", "-r", "-z", "--name-only", start, "--", `${plan.owns}/`]).split("\0").filter((p) => p && !lstatSync(join(git.root, p), { throwIfNoEntry: false })) : [];
  const out = ignored(git, absent);
  const gone = absent.filter((p) => !out.has(p));
  const ids = blobs(git, files);
  const zero = "0".repeat((start ?? ids[0] ?? "0".repeat(40)).length);
  git.must("list the files", ["update-index", "-z", "--index-info"], { input: [...gone.map((p) => `0 ${zero}\t${p}\0`), ...files.map((x, i) => `100644 ${ids[i]}\t${x.path}\0`)].join("") });
  const tree = git.must("write the files", ["write-tree"]).trim();
  const same = start !== null && git.must("read the branch", ["rev-parse", `${start}^{tree}`]).trim() === tree;
  // The main branch has all of it already, so there is nothing to commit, send or open a pull request for.
  if (same && start === base) return { commit: tip ?? base, onMain: true };
  if (same && start === tip) return { commit: tip, onMain: false };
  const commit = commitTree(git, tree, parents, plan.message);
  git.setRef(name, commit, tip);
  return { commit, onMain: false };
}

/** Writes each file's bytes as they are, no filter or line-ending rule in between, and returns their ids in order. */
export function blobs(git: FactoryGit, files: readonly SavedFile[]): string[] {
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
  const a = gate && asSaved(f, ref, (saved) => loadApproval(saved.f, ref, gate));
  return `${refString(ref)}: ${MILESTONE_WORDS[milestone]}${a ? `\n\nApproved by ${oneLine(hidePrivate(a.by))} on ${a.at.slice(0, 10)}.` : ""}`;
}

/** The part of the client's shared files this play recorded, as files that hold only that. */
function sharedParts(f: Factory, git: FactoryGit, ref: PlayRef): SavedFile[] {
  const out = leftOut(f, git, ref, sharedFiles().map(([file]) => `clients/${ref.client}/${file}`));
  return sharedFiles().flatMap(([file]) => {
    if (out.has(`clients/${ref.client}/${file}`)) return [];
    const { own } = partOf(file, readText(join(git.root, "clients", ref.client, file)), refString(ref));
    return own.length ? [{ path: `clients/${ref.client}/${file}`, bytes: Buffer.from(file === RECIPES_FILE ? `{"recipes":[${own.join(",")}]}` : own.join("\n")) }] : [];
  });
}

/** Everything one save does on this computer, with the play's lease held. */
function saveHeld(f: Factory, ref: PlayRef, milestone: Milestone, settings: SaveSettings): void {
  const branch = playBranch(ref);
  const rec: Kept = {
    play: refString(ref), milestone, at: nowIso(), to: settings.to!, branch,
    ...(settings.to === "github" && settings.repository ? { repository: settings.repository } : {}),
  };
  const write = (r: Kept) => writeJson(keptPath(f, ref), r);
  write({ ...rec, saving: true });
  const noteKeys = (files: readonly SavedFile[]) => {
    const held = mayHoldKeys(files);
    if (Object.keys(held).length) rec.mayHoldKey = held;
  };
  let git: FactoryGit | null = null;
  try {
    if (loadPlay(f, ref).status === "running") throw new SaveProblem("a stage was running");
    const known = settings.repository ? readSent(f, ref, settings.repository) : null;
    dropCopiedEvidence(f, ref);
    writeIndexEntry(f, ref, known?.pullRequest?.url);
    const g = (git = new FactoryGit(f.root));
    const { saved: own, stays } = playFiles(g, ref);
    if (stays.length) rec.stays = stays;
    const out = [...leftOut(f, g, ref, writes(ref, own))];
    if (out.length) rec.out = out;
    const { problem: recipesOut } = readRecipesFile(join(f.root, "clients", ref.client, RECIPES_FILE), f.root);
    if (recipesOut) rec.recipesOut = recipesOut;
    if (settings.to === "github") {
      if (!settings.repository) throw new SaveProblem("no repository is chosen", "gw save --to github --repo <owner/name>");
      if (!settings.chosenHere) throw new SaveProblem(`factory.yaml names ${settings.repository}, and nobody chose it on this computer`, `gw save --to github --repo ${settings.repository}`);
      const files = check(f, [...ownFiles(f, g, ref), ...sharedParts(f, g, ref)], (path) => Boolean(known?.versions[path]?.length));
      const name = `refs/greenware/saves/${refString(ref)}`;
      rec.message = messageFor(f, ref, milestone);
      const commit = commitTree(g, treeOf(g, files), [], rec.message);
      g.setRef(name, commit, g.ref(name));
      // GitHub gets the pages made from the shared files too.
      noteKeys([...files, ...readyToCommit(gather(g, sharedFiles().map(([, page]) => `clients/${ref.client}/${page}`))).files]);
      Object.assign(rec, { commit, title: pullRequestTitle(f, ref), body: pullRequestBody(f, ref) });
    } else {
      const base = g.head();
      const older = (path: string) => [g.ref(`refs/heads/${branch}`), base].some((c) => c !== null && g.own(["cat-file", "-e", `${c}:${path}`]).ok);
      let files: SavedFile[] = [];
      const saved = commitFiles(g, {
        branch, base,
        message: messageFor(f, ref, milestone),
        owns: `plays/${refString(ref)}`,
        files: (start) => (files = check(f, [...ownFiles(f, g, ref), ...sharedHere(f, g, ref, start)], older)),
      });
      noteKeys(files);
      if (saved.commit) {
        rec.commit = saved.commit;
        const has = g.must("list the branch's files", ["ls-tree", "-r", "-z", "--name-only", saved.commit, "--", `plays/${refString(ref)}/`, ...writes(ref, [])]).split("\0").filter(Boolean);
        const still = [...leftOut(f, g, ref, has.filter((x) => !x.startsWith("plays/") || playFileKind(x.split("/").slice(3).join("/")) === "saved"))];
        if (still.length) rec.stillThere = still.sort();
      }
      if (saved.onMain) rec.onMain = true;
    }
  } catch (e) {
    const p = e instanceof SaveProblem ? e : null;
    rec.problem = p ? p.message : `something went wrong (${oneLine(hidePrivate((e as Error).message)).slice(0, 200)})`;
    rec.next = p?.next ?? `gw save ${refString(ref)}`;
    delete rec.commit; // the one from before isn't this milestone
  } finally {
    git?.close();
  }
  write(rec);
}

/** The shared files for a branch of this computer: what it has, with this play's part as it is on disk. */
function sharedHere(f: Factory, git: FactoryGit, ref: PlayRef, start: string | null): SavedFile[] {
  const out = leftOut(f, git, ref, sharedFiles().map(([file]) => `clients/${ref.client}/${file}`));
  return sharedFiles().flatMap(([file, page]) => {
    const path = `clients/${ref.client}/${file}`;
    if (out.has(path)) return [];
    const { own } = partOf(file, readText(join(git.root, path)), refString(ref));
    if (!own.length || (file === RECIPES_FILE && !recordedHere(f, { client: ref.client, play: refString(ref) }, own))) return [];
    const had = start ? git.own(["cat-file", "blob", `${start}:${path}`]) : null;
    const before = had?.ok ? had.out : null;
    const { others } = partOf(file, before, refString(ref));
    if (file === RECIPES_FILE && !signedHere(f, ref.client, before, others)) throw new SaveProblem(`${path} on this branch was changed by hand, and gw doesn't sign that`);
    return mergeShared(f, ref.client, file, page, others, own);
  });
}

/** Writes that a play the first commit holds is in the main branch already: that is its first save, of the milestone it had then. */
export function recordFirst(f: Factory, ref: PlayRef, first: { commit: string; milestone: Milestone; stays: string[]; mayHoldKey: Record<string, string[]> }, repository?: string): void {
  writeJson(keptPath(f, ref), { play: refString(ref), milestone: first.milestone, at: nowIso(), to: repository ? "github" : "computer", branch: playBranch(ref), commit: first.commit, onMain: true, ...(first.stays.length ? { stays: first.stays } : {}), ...(Object.keys(first.mayHoldKey).length ? { mayHoldKey: first.mayHoldKey } : {}), ...(repository ? { repository } : {}) } satisfies Kept);
}

/** A play that passed a milestone while gw asked where to save: what the first commit holds is from before, and says so. */
export function noteMissedMilestone(f: Factory, ref: PlayRef, commit: string): void {
  const kept = readKept(f, ref);
  if (kept?.commit !== commit) return; // saved again since, on its own
  const now = milestoneOf(f, loadPlay(f, ref));
  if (now === kept.milestone) return;
  const { commit: _, onMain: __, ...rec } = kept;
  writeJson(keptPath(f, ref), { ...rec, milestone: now, problem: `it was sent as it was before "${MILESTONE_WORDS[now]}", which happened while gw was asking`, next: `gw save ${refString(ref)}` } satisfies Kept);
}

/** The factory with the choice as factory.yaml has it now: a Herdr driver may have loaded it before the person chose. */
export function currentSaves(f: Factory): Factory {
  try {
    const { saves } = FactoryConfig.parse(parseYaml(readFileSync(join(f.root, "factory.yaml"), "utf8")));
    return { ...f, config: { ...f.config, saves } };
  } catch {
    return f;
  }
}

/**
 * A play has passed a milestone: its index entry is written, it is saved in git here, and for GitHub a process of its own
 * starts to send it. Never throws, never stops the play and never waits for a network.
 */
export function saveMilestone(asked: Factory, ref: PlayRef, milestone: Milestone): void {
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) return;
  const f = currentSaves(asked);
  const settings = saveSettings(f);
  try {
    if (!settings.to) return writeIndexEntry(f, ref);
    withPlayLease(f, ref, () => saveHeld(f, ref, milestone, settings));
    if (settings.to === "github" && !readKept(f, ref)?.problem) sendLater(f, ref);
  } catch (e) {
    if (!settings.to) return; // the index is a convenience; the play's own records are whole
    const problem = e instanceof PlayBusyError ? "a stage was running" : `something went wrong (${oneLine(hidePrivate((e as Error).message)).slice(0, 200)})`;
    try {
      const { saving: _, ...before } = readKept(f, ref) ?? { play: refString(ref), to: settings.to, branch: playBranch(ref) };
      writeJson(keptPath(f, ref), { ...before, milestone, at: nowIso(), problem, next: `gw save ${refString(ref)}` } satisfies Kept);
    } catch {
      /* a disk that takes no file: nothing can be written down about it either */
    }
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

/** Saves a play where it is because a person asked, all the way to GitHub. `over`: files of which they take this computer's version. Throws PlayBusyError while a stage runs. */
export function saveNow(asked: Factory, ref: PlayRef, over?: Readonly<Record<string, Differs>>): SaveRecord {
  const f = currentSaves(asked);
  const settings = saveSettings(f);
  if (!settings.to) throw new FactoryError("Nobody has chosen where plays are saved yet, so nothing was saved.\nnext: gw save --to github --repo <owner/name>");
  withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    if (play.status === "running") throw new FactoryError(`${refString(ref)} was in the middle of ${play.stage}, so it wasn't saved: a play is saved between stages.\nnext: gw show ${refString(ref)}`);
    saveHeld(f, ref, milestoneOf(f, play), settings);
  });
  if (settings.to === "github" && !readKept(f, ref)?.problem) sendSave(f, ref, { asked: true, ...(over ? { over } : {}) });
  return readSave(f, ref)!;
}
