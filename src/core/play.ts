import { loadKept } from "./kept.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { diskProblem, isThere } from "./disk.ts";
import { appendJsonl, badFileError, isTempOf, nowIso, readFile, readJson, readText, slugify, UsageError, writeAtomic } from "./fsutil.ts";
import { type Factory, FactoryError, findClient, loadClient, newIdProblem, resolveClient } from "./factory.ts";
import { workspaceDoubt } from "./onboard.ts";
import { ensureSigningKey, hasFactorySecret, secretHelp, secretHint, verifyRecord } from "./integrity.ts";
import { listed, printable } from "./printable.ts";
import { hideEvent, hideInState } from "./private-data.ts";
import { holdsBlank, holdsOnlyKeys, isPlaceholder, WordsError } from "./reasons.ts";
import { holdsSecret, NOT_A_SECRET, plain, refuseSecrets, shownBack } from "./secrets.ts";
import { Breakdown, type Deliverable, PlayEvent, PlayState, type PlayStatus, type StageId, type WorkbookSnapshot } from "./schemas.ts";
import { withoutOtherClients } from "./workspace-owner.ts";
import { WORKBOOK_FILE, workbookBytes } from "./workbook.ts";

export interface PlayRef {
  client: string;
  id: string;
}

export function playDir(f: Factory, ref: PlayRef): string {
  return join(f.root, "plays", ref.client, ref.id);
}

/** Parse "client/play-id" (pure: no file access). Case and a trailing "/" (shell completion) are forgiven. */
export function parseRef(text: string): PlayRef {
  const norm = text.trim().replace(/\/+$/, "").toLowerCase();
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/.exec(norm);
  if (!m) throw new FactoryError(`Expected <client>/<play-id>, got "${shownBack(text)}"`);
  return { client: m[1]!, id: m[2]! };
}

/**
 * Resolve what a person typed to a play ref: "client/play-id" as parseRef does, or a bare play id when
 * exactly one client has a play by that id. Doesn't check that a "client/play-id" exists (loadPlay does).
 */
export function resolveRef(f: Factory, text: string): PlayRef {
  const norm = text.trim().replace(/\/+$/, "").toLowerCase();
  if (norm.includes("/")) return parseRef(text);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(norm)) throw new FactoryError(`Expected <client>/<play-id>, got "${shownBack(text)}"`);
  const hits = playDirs(f).filter((r) => r.id === norm);
  if (hits.length === 1) return hits[0]!;
  if (!hits.length) {
    const client = findClient(f, norm);
    if (client) throw new FactoryError(`No play "${client}": that is a client. ${playsOf(f, client)}`);
  }
  if (hits.length > 1) throw new FactoryError(`"${norm}" names plays of ${hits.length} clients (${hits.map(refString).join(", ")}); use <client>/<play-id>.`);
  throw new FactoryError(`No play "${norm}". Use <client>/<play-id>; gw status lists every play.`);
}

/** Every play folder (client/id) that has a state.json, without reading it. */
export function playDirs(f: Factory, client?: string): PlayRef[] {
  const root = join(f.root, "plays");
  const out: PlayRef[] = [];
  for (const c of client ? [client] : subdirs(root)) {
    for (const id of subdirs(join(root, c))) if (isThere(join(root, c, id, "state.json"))) out.push({ client: c, id });
  }
  return out;
}

const LOST = "is missing, though the rest of the play is there. Restore it from git.";
/** A start cut short was never in git; the same words finish it, whichever id the play was to have. */
const UNSAVED = "If git has no state.json for it, give gw idea the same words again and it finishes this play.";

/**
 * The words in a play folder that holds nothing else of a play: gw idea was stopped after its first write. Null for any other folder.
 * `workbook`: also with the workbook it was to rebuild beside them, which is written before state.json too.
 */
function onlyIdea(f: Factory, ref: PlayRef, workbook: boolean): string | null {
  const dir = playDir(f, ref);
  const path = join(dir, "idea.md");
  const written = ["idea.md", ...(workbook ? [WORKBOOK_FILE] : [])];
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  // The next write is state.json's: stopped in it, gw leaves that file under its temp name.
  if (readdirSync(dir, { withFileTypes: true }).some((x) => !written.includes(x.name) && !(x.isFile() && [...written, "state.json"].some((of) => isTempOf(x.name, of))))) return null;
  return readText(path);
}

/** What is wrong with a play whose state.json is gone. */
const lostState = (f: Factory, ref: PlayRef) =>
  `${join(playDir(f, ref), "state.json")} ${onlyIdea(f, ref, true) === null ? LOST : `is missing, though the rest of the play is there: only its idea was saved. ${UNSAVED}`}`;

/** Play folders whose state.json is gone while the idea or the history written with it is still there, so they are damaged, not empty. */
function lostPlays(f: Factory, client?: string): PlayRef[] {
  const root = join(f.root, "plays");
  return (client ? [client] : subdirs(root)).flatMap((c) => subdirs(join(root, c)).map((id) => ({ client: c, id }))).filter((ref) => isLost(f, ref));
}

function isLost(f: Factory, ref: PlayRef): boolean {
  const state = join(playDir(f, ref), "state.json");
  return !isThere(state) && (["events.jsonl", "idea.md"].some((name) => existsSync(join(playDir(f, ref), name))) || Boolean(lstatSync(state, { throwIfNoEntry: false })));
}

/** Directory names under `dir` (a stray .DS_Store or README is not a client or a play). */
function subdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => (d.isDirectory() || (d.isSymbolicLink() && isDir(join(dir, d.name)))) && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function noPlayError(f: Factory, ref: PlayRef): FactoryError {
  if (!existsSync(join(f.root, "clients", ref.client, "client.yaml"))) {
    return new FactoryError(`No play ${refString(ref)}: there is no client "${ref.client}" (gw client list shows them).`);
  }
  return new FactoryError(`No play ${refString(ref)}. ${playsOf(f, ref.client)}`);
}

/** "acme has: la-01, la-02 (gw status acme)." */
function playsOf(f: Factory, client: string): string {
  const ids = playDirs(f, client).map((r) => r.id);
  const shown = ids.slice(0, 10).join(", ") + (ids.length > 10 ? `, … (${ids.length - 10} more)` : "");
  return `${ids.length ? `${client} has: ${shown}` : `${client} has no plays yet`} (gw status ${client}).`;
}

export function refString(ref: PlayRef): string {
  return `${ref.client}/${ref.id}`;
}

/**
 * Load a play's state. state.json sits in the agent's working folder, so it must carry the engine's
 * signature and name the play it was loaded as; anything else was not written by the engine.
 */
export function loadPlay(f: Factory, ref: PlayRef): PlayState {
  const path = join(playDir(f, ref), "state.json");
  if (!isThere(path)) throw isLost(f, ref) ? new FactoryError(lostState(f, ref)) : noPlayError(f, ref);
  const fix = "Restore it from git, or move the play aside.";
  let raw: Record<string, unknown>;
  const text = readFile(path);
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    throw badFileError(path, e, fix);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FactoryError(`${path} is not a play state object. ${fix}`);
  if (!hasFactorySecret(f.root)) throw new FactoryError(`${refString(ref)}: can't verify state.json: ${secretHelp(f.root)}`);
  if (!verifyRecord(f.root, raw)) {
    throw new FactoryError(
      `${refString(ref)}: state.json was modified outside the engine, or this factory's .greenware/secret isn't the one that signed it (signature mismatch); refusing to run it. If the factory was moved through git or copied to a new machine, copy the original .greenware/secret over (never through git)`,
    );
  }
  const parsed = PlayState.safeParse(raw);
  if (!parsed.success) throw badFileError(path, parsed.error, fix);
  const state = parsed.data;
  if (state.client !== ref.client || state.id !== ref.id) {
    throw new FactoryError(`${refString(ref)}: state.json names ${state.client}/${state.id}; refusing to run it`);
  }
  return state;
}

/** A play another one names: null when there is none, or when it can't be read or didn't come from the engine, so nothing it says is relied on. */
export function readPlay(f: Factory, name: string): PlayState | null {
  try {
    const path = join(playDir(f, parseRef(name)), "state.json");
    // A factory without its secret can't tell, and runs nothing: what the file says is shown.
    return hasFactorySecret(f.root) && !verifyRecord(f.root, JSON.parse(readFile(path)) as Record<string, unknown>) ? null : readJson(path, PlayState);
  } catch {
    return null;
  }
}

/** Retirement is terminal: a retired play refuses to run, retry, reopen, accept or take a gate decision. */
export function assertNotRetired(play: PlayState, doing: string): void {
  if (play.status !== "retired") return;
  throw new FactoryError(`${refString(play)} is retired: its Clay resources were cleaned up, so it can't ${doing}. Start a new play (gw idea ${play.client} "<idea>"); gw retire ${refString(play)} --confirm finishes any cleanup still pending.`);
}

export function savePlay(f: Factory, state: PlayState): PlayState {
  const next = PlayState.parse({ ...hideInState(state), updatedAt: nowIso() });
  writeSignedRecord(f, join(playDir(f, state), "state.json"), "state.json", next as unknown as Record<string, unknown>);
  return next;
}

export function appendEvent(
  f: Factory,
  ref: PlayRef,
  type: PlayEvent["type"],
  data: Record<string, unknown> = {},
  stage?: StageId,
): void {
  const ev = PlayEvent.parse({ ts: nowIso(), play: refString(ref), stage, type, data: hideEvent(type, data) });
  appendJsonl(join(playDir(f, ref), "events.jsonl"), ev);
}

export function readEvents(f: Factory, ref: PlayRef): PlayEvent[] {
  const path = join(playDir(f, ref), "events.jsonl");
  if (!existsSync(path)) return [];
  // An append cut short (a killed process) or a hand edit leaves a bad line; skip it, keep the rest.
  const out: PlayEvent[] = [];
  for (const line of readFile(path).split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = PlayEvent.safeParse(JSON.parse(line));
      if (ev.success) out.push(ev.data);
    } catch {
      /* not JSON */
    }
  }
  return out;
}

export function setStatus(f: Factory, state: PlayState, status: PlayStatus, words?: string): PlayState {
  const prev = state.status;
  const message = words === undefined ? undefined : withoutOtherClients(words);
  const next = savePlay(f, { ...state, status, statusMessage: message });
  if (prev !== status || message) {
    appendEvent(f, state, "status.changed", { from: prev, to: status, message }, state.stage);
  }
  // Loaded here, not at the top: pane-text.ts needs this module's play folders.
  if (status === "done" || status === "retired") (require("./pane-text.ts") as typeof import("./pane-text.ts")).dropPaneTexts(f, state);
  return next;
}

function uniqueId(f: Factory, client: string, base: string): string {
  const existing = new Set(subdirs(join(f.root, "plays", client)));
  for (let n = 1; ; n++) {
    const id = `${base}-${String(n).padStart(2, "0")}`;
    if (!existing.has(id)) return id;
  }
}

/** Openers people type before the actual idea ("start a play where we …", "can you build …"). */
const LEAD_IN =
  /^(?:(?:please|pls|hey|ok|okay|so|can you|could you|would you|i want(?: you)? to|i'd like(?: you)? to|we want to|we need to|let'?s|help me|start|create|build|set up|spin up)\s+)*(?:(?:(?:a|an|the)\s+)?(?:new\s+)?(?:play|workflow|campaign)\s+)?(?:(?:where|that|which|to|for|so that|in which)\s+)?(?:(?:we|i|you)\s+)?/i;

/**
 * Email addresses, and digits written like a phone number (7 or more, with only a phone's punctuation between them).
 * That also takes a date or a range such as 1000-5000 out of a name, which loses nothing: idea.md has every word.
 */
const CONTACT = /[^\s@]{1,100}(?:@|%40)[^\s@]+|[^\s@]{1,100} ?@ ?[^\s@]+\.[^\s@]+|\+?\(?\d(?:[ ().\/-]{0,3}\d){6,}/gi;

/**
 * A play id that reads like the idea: lead-in phrases dropped, cut at a word boundary. A play's name shows on screens,
 * in Slack and in folder names, so an email address or a phone number in the idea is left out of it.
 */
export function playSlug(idea: string, max = 40): string {
  const words = plain(idea).replace(CONTACT, " ").trim();
  const s = slugify(words.replace(LEAD_IN, "") || words, 200);
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const i = cut.lastIndexOf("-");
  return i > 0 ? cut.slice(0, i) : s.slice(0, max);
}

/**
 * Refuse text no play can start from, before anything is written: a stray "?", an emoji, or a pasted password or key.
 * `notASecret`: a person says that what looks like one isn't; a known key is refused all the same.
 */
export function checkIdea(idea: string, client = "<client>", opts: { notASecret?: boolean } = {}): void {
  refuseSecrets(idea, "This idea", { notASecret: opts.notASecret, goOn: `gw idea ${client} - ${NOT_A_SECRET}` });
  if (!holdsOnlyKeys(idea) && isPlaceholder(idea)) throw new WordsError(`${printable(idea)} is a blank to fill in, not an idea, so nothing was started.\nnext: gw idea ${client} "<raw idea>"`);
  const blank = holdsBlank(idea);
  if (blank) throw new WordsError(`This idea still has the blank ${printable(blank)} in it, so nothing was started. Put your own words there.\nnext: gw idea ${client} "<raw idea>"`);
  if (holdsOnlyKeys(idea) || !/[\p{L}\p{N}]/u.test(idea)) throw new WordsError(`An idea needs words; ${idea.trim() ? "this one has no letters or numbers" : "this one is empty"}, so nothing was started.\nnext: gw idea ${client} "<raw idea>"`);
}

/** The status message of a play whose words are still being moved from another: see movingFrom in hold.ts. */
export const MOVING_FROM = "Being moved here from ";

/**
 * Starts a play from the person's own words, which are saved exactly as given. With `namesClients` (other clients the
 * idea names, and nobody said which one it is for) the play is held from its first write: see hold.ts. `movedFrom` is
 * the held play whose words these are: the new play is held too, until moveHeld lets it go.
 */
export function createPlay(f: Factory, named: string, idea: string, opts: { id?: string; notASecret?: boolean; namesClients?: readonly { id: string; name: string }[]; movedFrom?: PlayRef; workbook?: WorkbookSnapshot } = {}): PlayState {
  checkIdea(idea, findClient(f, named) ?? undefined, opts);
  refuseSecrets(opts.id, "The --id");
  const problem = opts.id === undefined ? null : newIdProblem(opts.id);
  if (problem) throw new UsageError(`"${printable(opts.id!)}" can't be a play id: ${problem}. Use --id ${slugify(opts.id!)}, or leave --id out and gw names the play from the idea.`);
  const client = resolveClient(f, named); // validates the client exists
  const c = loadClient(f, client);
  // Every stage after Gate A writes to the client's workspace; find out now, not after an approval.
  if (!c.clayWorkspaceId) {
    throw new FactoryError(
      `Client ${client} has no Clay workspace pinned, so a play would stop at Build. Run gw client login ${client} (checklist: gw client status ${client})`,
    );
  }
  const doubt = workspaceDoubt(c);
  if (doubt) {
    throw new FactoryError(
      `Client ${client}'s pinned Clay workspace ${c.clayWorkspaceId} (${c.clayWorkspaceName}) may not be ${c.name}'s (${doubt}), and nobody has confirmed it. Every stage after Gate A would build there. Only a person can confirm it: ask the user to run this in their own terminal and answer its prompt (don't pass --yes):\n  gw client login ${client}`,
    );
  }
  ensureSigningKey(f.root, "No play was started");
  const written = `# Idea\n\n${idea}\n`;
  // The same words again finish a start that was cut short; a second folder would leave the first one damaged for good.
  const id = opts.id ?? lostPlays(f, client).find((x) => onlyIdea(f, x, !!opts.workbook) === written)?.id ?? uniqueId(f, client, playSlug(idea));
  const ref = { client, id };
  if (existsSync(join(playDir(f, ref), "state.json"))) throw new FactoryError(`Play ${refString(ref)} exists`);
  // Damaged, not free: writing here would replace its idea. The same words, and nothing else yet, are a start cut short.
  if (isLost(f, ref) && onlyIdea(f, ref, !!opts.workbook) !== written) {
    throw new FactoryError(`${playDir(f, ref)} already holds a play, and its state.json is missing, though the rest of the play is there. Nothing was started or changed. Restore that file from git, or give the new play another --id.\nnext: gw doctor`);
  }
  const ts = nowIso();
  const others = opts.namesClients ?? [];
  const from = opts.movedFrom;
  const workbook = opts.workbook ? { snapshot: opts.workbook, ...workbookBytes(opts.workbook) } : null;
  const state = PlayState.parse({
    schema: "greenware.play/v1",
    id,
    client,
    idea,
    ...(workbook ? { workbook: { id: workbook.snapshot.workbook.id, sha256: workbook.hash } } : {}),
    stage: "decompose",
    ...(from ? { status: "waiting_human", statusMessage: `${MOVING_FROM}${refString(from)}` } : others.length ? { status: "waiting_human", statusMessage: `The idea names ${listed([...new Set(others.map((o) => o.name))], "and")} too: which client is it for?` } : { status: "ready" }),
    createdAt: ts,
    updatedAt: ts,
  });
  writeAtomic(join(playDir(f, ref), "idea.md"), written);
  if (workbook) writeAtomic(join(playDir(f, ref), WORKBOOK_FILE), workbook.text);
  savePlay(f, state);
  recordCreated(f, state, opts);
  return state;
}

/** The last write of a new play: where its idea came from. */
export function recordCreated(f: Factory, play: PlayState, opts: Pick<NonNullable<Parameters<typeof createPlay>[3]>, "notASecret" | "namesClients" | "movedFrom">): void {
  const { idea } = play;
  const others = opts.namesClients ?? [];
  appendEvent(f, play, "play.created", { idea, ...(play.workbook ? { workbook: play.workbook.id } : {}), ...(opts.notASecret && holdsSecret([idea]) ? { notASecret: true } : {}), ...(others.length ? { namesClients: others.map((o) => o.id) } : {}), ...(opts.movedFrom ? { movedFrom: refString(opts.movedFrom) } : {}) });
}

/** A play folder listPlays couldn't read: the CLI warns about it on stderr instead of failing the board. */
export interface PlayProblem {
  ref: PlayRef;
  path: string;
  message: string;
}

/**
 * Every readable play (oldest first), plus the play folders that couldn't be read and why. `unverified` names the
 * readable plays the engine would refuse to run because their signature doesn't verify (a factory moved through
 * git has no secret): they stay on the board, but the board must not call them healthy.
 */
export function listPlaysWithProblems(f: Factory, client?: string): { plays: PlayState[]; problems: PlayProblem[]; unverified: PlayProblem[] } {
  const plays: PlayState[] = [];
  const problems: PlayProblem[] = [];
  const unverified: PlayProblem[] = [];
  const secret = hasFactorySecret(f.root);
  for (const ref of playDirs(f, client)) {
    const path = join(playDir(f, ref), "state.json");
    try {
      const raw = JSON.parse(readFile(path)) as Record<string, unknown>;
      plays.push(readJson(path, PlayState, "Restore it from git, or move the play aside."));
      if (!secret) unverified.push({ ref, path, message: `can't verify it: ${secretHint(f.root)}` });
      else if (!verifyRecord(f.root, raw)) unverified.push({ ref, path, message: "its signature doesn't verify: state.json was edited outside the engine, or .greenware/secret isn't the one that signed it" });
    } catch (e) {
      problems.push({ ref, path, message: printable((diskProblem(e as Error, []) ?? (e as Error)).message) });
    }
  }
  for (const ref of lostPlays(f, client)) {
    const path = join(playDir(f, ref), "state.json");
    problems.push({ ref, path, message: lostState(f, ref) });
  }
  return { plays: plays.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), problems, unverified };
}

/** Every readable play, oldest first. Unreadable play folders are skipped (listPlaysWithProblems names them). */
export function listPlays(f: Factory, client?: string): PlayState[] {
  return listPlaysWithProblems(f, client).plays;
}

/** How Decompose read the idea, in the person's terms: what the workflow does, what starts it, where results go. */
export interface Reading {
  /** What Decompose decided to make: a workflow, segment, function, routine or one-off search. */
  kind: Deliverable;
  blueprint: string | null;
  job: string;
  trigger: string;
  destinations: string[];
}

export function loadReading(f: Factory, ref: PlayRef): Reading | null {
  const p = join(playDir(f, ref), "breakdown.json");
  // As gw saved it when Decompose ended, whatever is in the file now (kept.ts).
  const kept = loadKept(playDir(f, ref))?.reading;
  if (kept === undefined && !existsSync(p)) return null;
  try {
    const b = kept === undefined ? readJson(p, Breakdown) : Breakdown.parse(JSON.parse(kept));
    return { kind: b.requestType, blueprint: b.blueprint, job: b.job, trigger: b.trigger, destinations: b.destinations };
  } catch {
    return null; // an invalid breakdown is reported by Decompose's validation
  }
}

export function readingLines(r: Reading): string[] {
  return [`makes:    ${r.kind.replace(/_/g, "-")}${r.blueprint ? ` (blueprint ${r.blueprint})` : " (no blueprint)"}`, `does:     ${r.job}`, `starts:   ${r.trigger}`, `results:  ${r.destinations.join("; ")}`];
}
