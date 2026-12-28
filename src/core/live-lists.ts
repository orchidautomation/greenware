import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actionTarget, workflowOwner } from "../clay/actions.ts";
import { classify } from "../clay/classes.ts";
import { argParts } from "../clay/clayx.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { bareId, calledFunctions } from "./function-contracts.ts";
import { sha256 } from "./fsutil.ts";
import type { GoLiveEdit } from "./golive.ts";
import { canonical } from "./integrity.ts";
import { isUnread, livePlays, pauseTarget, signedWorkflows, targetOf } from "./live-plays.ts";
import { type LiveMap, mentions, pages, reachedFrom, readMapSync, Reads, says, startedBy, strings } from "./live-starts.ts";
import { type StepLists, stepLists, uncheckedNow, withCode } from "./held-lists.ts";
import { NotInClay } from "./live-state.ts";
import { type ListCheck as Remembered, listCheckOf, rememberListCheck, savedLists, versionOf, type Vouched } from "./list-checks.ts";
import { isPaused, otherPauses, pausePath, standingPause } from "./pause-record.ts";
import { buildsFunction } from "./pipeline.ts";
import { listPlays, listPlaysWithProblems, loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { quoted } from "./printable.ts";
import { visible } from "./reasons.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { playSnapshot } from "./snapshot.ts";
import { listProblems, namedLists, planSuppressionHashes, suppressionListDrift, suppressionLists } from "./suppression.ts";

/**
 * The one check that nothing starts on an old opt-out list (ORCHID-762). Everything in gw that starts a workflow by
 * something other than Publish asks it: `gw resume`, every `gw action` (startsAfter says what each one can start), and
 * a new filter for a saved audience a live play uses. Gate B and Publish ask it about the workflows a draft calls
 * (draftCalls). It looks at every workflow that would run, not only the play
 * named: what a schedule's instructions name, and what each of those calls. Publish has its own check, bound to Gate B
 * (gates.ts, freeze.ts), and so have a play's test runs (clayx).
 */

/** Why nothing may start: a list that changed, or one nobody can date. There is no override. */
export interface Block {
  /** The play it is about. */
  ref: string;
  why: string;
  /** The command that puts it right. */
  next: string | null;
  /** The live workflows between what would start and this one: each calls it, or what does, so each needs a new version too. */
  via?: string[];
}

/** Something that would run, and whose lists nobody can check here: a person decides. */
export interface Unchecked {
  id: string;
  why: string;
  /** What the yes is about: with another version, or a list saved again, it is asked again. */
  version?: string;
  lists?: Record<string, string>;
  /** Set for a live workflow: the yes is remembered, so it isn't asked at every start (list-checks.ts). */
  workflowId?: string;
  /** All of it is a list whose step is gone from a version that was read: there is no step to compare with anything. */
  gone?: true;
}

/** A play a person paused, that would run all the same: it starts only when a person says yes to a question that names it. */
export interface PausedPlay {
  ref: string;
  why: string;
  /** Which pause it is: a yes at Gate B is to this one, never to one that comes after it. */
  pause: string;
  /** That pause, or a resume of it, didn't finish, so part of the play may be running. */
  half?: true;
}

export interface ListCheck {
  blocked: Block[];
  unchecked: Unchecked[];
  paused: PausedPlay[];
  /** Not checked here either, and a person said yes to exactly this before. */
  settled?: string[];
}

/** The play that brings a live workflow's list up to date: a change to a live play is a new play, approved like any other. */
export const updateListCommand = (client: string, ref: string, list: string) => `gw idea ${client} ${quoted(`change ${ref}: use the updated ${list} suppression list`)}`;

/** A play that published something, and nobody can read what. `workflowIds`: what the signed records still say it was. */
interface LostPlay {
  ref: string;
  why: string;
  workflowIds: string[];
}

/** Which plays run which workflow, by their records. */
interface Claims {
  byId: Map<string, PlayState[]>;
  lost: LostPlay[];
}

/** Plays that published something, whose record of it can't be used. */
export function lostPlays(f: Factory, client: string): LostPlay[] {
  return [
    ...livePlays(f, client).flatMap((x) => (isUnread(x) && !x.live ? [{ ref: x.ref, why: x.problem, workflowIds: signedWorkflows(f, x.play) }] : [])),
    ...listPlaysWithProblems(f, client).problems.filter((x) => existsSync(join(playDir(f, x.ref), "published.json"))).map((x) => ({ ref: refString(x.ref), why: "its state.json can't be read", workflowIds: signedWorkflows(f, x.ref) })),
  ];
}

function claims(f: Factory, client: string): Claims {
  const byId = new Map<string, PlayState[]>();
  const claim = (id: string, play: PlayState) => byId.set(id, [...(byId.get(id) ?? []), play]);
  const recorded = new Set<string>();
  for (const x of livePlays(f, client)) {
    const live = targetOf(x);
    if (!live) continue;
    recorded.add(x.ref);
    claim(live.workflowId, x.play);
  }
  // One whose publish record is missing or damaged: the signed records still name its workflow.
  for (const play of listPlays(f, client)) if (!recorded.has(refString(play))) for (const id of signedWorkflows(f, play)) claim(id, play);
  return { byId, lost: lostPlays(f, client) };
}

interface Pause extends PausedPlay {
  /** Null when its record is damaged and nothing else says which workflow it stopped. */
  workflowId: string | null;
}

/** Every play of the client a person paused, or may have: a record that can't be used is never read as "not paused". */
function pausesOf(f: Factory, client: string): Pause[] {
  return otherPauses(f, { client, id: "" }).filter((x) => !x.record || standingPause(f, x.ref)).map(({ ref: play, record, problem }) => {
    const ref = refString(play);
    if (record && !isPaused(record)) return { ref, pause: record.pausedAt, workflowId: record.workflowId, half: true, why: `a pause or resume of ${ref} didn't finish (gw pause, ${record.pausedAt.slice(0, 10)}), so part of it may be running, and the rest would run again` };
    if (record) return { ref, pause: record.pausedAt, workflowId: record.workflowId, why: `${ref} is paused (gw pause, ${record.pausedAt.slice(0, 10)}) and would run again` };
    let workflowId: string | null = null;
    try {
      const target = pauseTarget(f, loadPlay(f, play));
      if (typeof target !== "string") workflowId = target.workflowId;
    } catch {}
    let damaged = "";
    try {
      damaged = readFileSync(pausePath(f, play), "utf8");
    } catch {}
    return { ref, pause: sha256([damaged]), workflowId, why: `${ref} may be paused, and ${workflowId ? "would" : "may"} run again: ${problem}` };
  });
}

/** The opt-out lists a play's live workflow holds, against the ones saved now. Nothing in any of them: all are current. */
export interface HeldNow {
  /** Lists saved again since. */
  old: string[];
  /** Lists it uses, and nobody can tell in which version. */
  undated: string[];
  /** Why nobody can tell whether it holds any other. */
  unsure: string[];
  /** What a yes to those two would be about. */
  about?: Vouched;
  /** All of `unsure` is lists whose step is gone, and every live step was read. */
  gone?: true;
  /** The yes a person gave before, which still covers them: both are empty then. */
  settled?: Remembered;
}

/** What runs of a workflow, as Clay shows it. */
export interface LiveNow {
  versions: string[];
  /** The lists its steps hold, or null when Clay didn't show them. */
  steps: () => StepLists | null;
  /** Clay has no such workflow any more: nothing of it runs, so nothing of it holds a list. */
  deleted?: true;
}

/** The version Build's record of this play is of, once it is live: Publish signs it. Only a workflow without go-live edits goes live as it was tested. */
function recordedVersion(play: PlayState, snap: SnapshotRecord, workflowId: string): string | null {
  const went = play.wentLive;
  if (went?.workflowId === workflowId && went.builtSnapshotId === snap.snapshotId) return went.snapshotId;
  return !went && snap.workflowId === workflowId ? snap.snapshotId : null;
}

/**
 * What Build recorded answers it while the version Build recorded is the one that is live. Somebody can publish another
 * one in Clay, and an earlier gw recorded a workflow's planned lists only: then the live steps answer, as far as Clay
 * shows them, and each live version has to hold every list the plan names or Build recorded. `now`: undefined when nobody looked at Clay, and null when it couldn't be read.
 */
export function heldNow(f: Factory, play: PlayState, workflowId: string, now?: LiveNow | null): HeldNow {
  if (now?.deleted) return { old: [], undated: [], unsure: [] };
  const fn = buildsFunction(play.deliverable);
  const { snap, problem } = playSnapshot(f, play, fn ? undefined : workflowId);
  const recorded = snap ? recordedVersion(play, snap, workflowId) : null;
  const own = recorded !== null && (!now || now.versions.every((v) => v === recorded));
  const known = own ? snap!.suppressionHashes : undefined;
  const complete = !!known && snap!.suppressionFrom === "steps";
  const held = complete ? null : (now?.steps() ?? null);
  const hashes = { ...known, ...held?.hashes };
  const planned = fn ? [] : Object.keys(planSuppressionHashes(f, play));
  const each = held ? held.each ?? [{ version: null, lists: Object.keys(held.hashes), whole: !held.unknown.length }] : [];
  // Lists it went live with, or should have: each version whose steps were all read, and that doesn't hold one.
  const gone = complete ? [] : [...new Set([...planned, ...Object.keys(snap?.suppressionHashes ?? {})])].sort().flatMap((list) => {
    const lacks = known?.[list] === undefined ? each.filter((v) => v.whole && !v.lists.includes(list)) : [];
    const from = lacks.length === each.length ? "" : ` from its live version${lacks.length === 1 ? "" : "s"} ${lacks.map((v) => v.version).join(", ")}`;
    return lacks.length ? [{ list, why: `the step for "${list}" is gone${from}, so people on it can be contacted` }] : [];
  });
  const undated = complete ? [] : planned.filter((x) => hashes[x] === undefined && !gone.some((y) => y.list === x));
  const saved = suppressionLists(f, play.client).length > 0;
  // Steps nobody named for a list, and no list to compare them with: there is nothing to tell until one is saved.
  const shown = held && !(held.unnamed && !saved) ? held.unknown : [];
  const unsure = [
    ...(problem ? [`${problem}, so nobody can tell which opt-out lists it holds`] : []),
    ...gone.map((x) => x.why),
    ...(complete ? uncheckedNow(f, play.client, snap!) : held ? shown : saved && !undated.length ? [NO_RECORD] : []),
    ...(complete && now === null && saved ? ["which version of it is live couldn't be read, so nobody can tell which opt-out lists it holds"] : []),
  ];
  // A damaged list is no newer one: nobody can tell.
  const broken = listProblems(f, play.client).filter((x) => hashes[x.name] !== undefined);
  unsure.push(...broken.map((x) => `whether it holds the current list can't be told: ${x.text}`));
  const old = suppressionListDrift(f, play, hashes).filter((x) => !broken.some((y) => y.name === x));
  const version = now ? versionOf(now.versions) : now === undefined ? recorded : null;
  if (!version || !(undated.length || unsure.length)) return { old, undated, unsure };
  const all = savedLists(f, play.client);
  // Every step was read, so only the lists that are gone are in question: saving another one asks nothing again.
  const onlyGone = !!gone.length && unsure.length === gone.length && !undated.length;
  const about = { workflowId, version, lists: onlyGone ? Object.fromEntries(gone.map((x) => [x.list, all[x.list] ?? "missing"])) : all };
  const settled = listCheckOf(f, play.client, about);
  return settled ? { old, undated: [], unsure: [], settled } : { old, undated, unsure, about, ...(onlyGone ? { gone: true as const } : {}) };
}
/** Said while its live steps haven't been read. */
export const NO_RECORD = "no record says which opt-out lists it holds, and its live steps haven't been read";

/** What runs of a workflow. Null when a version of it couldn't be read, or Clay doesn't list it and doesn't say that it is gone: which one is live isn't known then. */
export function liveNow(f: Factory, client: string, read: Reads["clay"]["read"], workflowId: string, map: LiveMap): LiveNow | null {
  if (!map.names.has(workflowId)) {
    try {
      read(["workflows", "get", workflowId]);
    } catch (e) {
      if (e instanceof NotInClay) return { versions: [], steps: () => null, deleted: true };
    }
    return null;
  }
  if (map.unread.has(workflowId)) return null;
  const graphs = map.graphs.get(workflowId) ?? [];
  let lists: StepLists | null | undefined;
  return {
    versions: map.live.find((w) => w.id === workflowId)?.versions ?? [],
    steps: () => (lists ??= graphs.length ? stepLists(f, client, graphs.map((g) => withCode(read, workflowId, g))) : null),
  };
}

/** The command that makes a version of a live play that holds the lists saved now. */
export const rebuildListsCommand = (client: string, ref: string) => `gw idea ${client} ${quoted(`change ${ref}: rebuild it with the current opt-out lists`)}`;

/** Why a play may not start on the lists saved now, or what nobody can tell about them. */
function listAnswer(f: Factory, play: PlayState, workflowId: string, now: LiveNow | null): { block?: Block; unknown?: Omit<Unchecked, "id">; settled?: string } {
  const ref = refString(play);
  try {
    const { old, undated, unsure, about, settled, gone } = heldNow(f, play, workflowId, now);
    if (old.length) return { block: { ref, why: `${old.length === 1 ? "an opt-out list" : "opt-out lists"} changed since it went live (${old.map((x) => `"${x}"`).join(", ")}), and it still holds the old one: starting it contacts people on the new list`, next: updateListCommand(play.client, ref, old[0]!) } };
    if (settled) return { settled: saidBefore(ref, settled) };
    const why = [...(undated.length ? [`no record says which version of ${undated.map((x) => `"${x}"`).join(", ")} it holds`] : []), ...unsure];
    return why.length ? { unknown: { why: `${ref}: ${why.join("; ")}`, ...about, ...(gone ? { gone } : {}) } } : {};
  } catch (e) {
    return { unknown: { why: `${ref}: which opt-out lists it holds couldn't be read: ${(e as Error).message}` } };
  }
}
const saidBefore = (what: string, x: Remembered) => `${what} (${x.by}, ${x.at.slice(0, 10)})`;

/** What starting something runs: every workflow it reaches, and the ones it starts itself. */
export interface WouldRun {
  ids: Set<string>;
  direct: Set<string>;
  /** Live workflows on the way whose steps couldn't be read. */
  unread: Set<string>;
  unchecked: Unchecked[];
}

/** One client's workflows and plays, to ask what a start would run. */
export class ListGuard {
  private readonly claims: Claims;
  private readonly pauses: Pause[];
  constructor(private readonly f: Factory, private readonly client: string, private readonly map: LiveMap, private readonly read: Reads["clay"]["read"]) {
    this.claims = claims(f, client);
    this.pauses = pausesOf(f, client);
  }

  /** Workflows Clay may call unpublished, and that count all the same: each is a play's, or was paused as one. */
  own(): Set<string> {
    return new Set([...this.claims.byId.keys(), ...this.claims.lost.flatMap((x) => x.workflowIds), ...this.pauses.flatMap((x) => x.workflowId ?? [])]);
  }

  /** What starting these workflows runs. A play's workflow counts though Clay says it isn't published: that isn't proof a call can't start it. */
  reach(ids: Iterable<string>, into: WouldRun = { ids: new Set(), direct: new Set(), unread: new Set(), unchecked: [] }): WouldRun {
    for (const id of ids) {
      into.direct.add(id);
      const runs = reachedFrom(this.map, id, this.own());
      runs.ids.forEach((x) => into.ids.add(x));
      runs.unread.forEach((x) => into.unread.add(x));
    }
    return into;
  }

  /** Every workflow a schedule's instructions name, by id, by name or by its play. `unknown`: ids nobody here knows. */
  named(text: string): { ids: string[]; unknown: string[] } {
    const known = new Set([...this.map.live.map((w) => w.id), ...this.claims.byId.keys()]);
    const ids = new Set([...known].filter((id) => mentions(text, id)));
    // One name too many only means one more play to check. A play's workflow counts though Clay calls it unpublished.
    for (const [id, name] of this.map.names) if (known.has(id) && says(text, name, 3)) ids.add(id);
    for (const [id, plays] of this.claims.byId) if (plays.some((p) => mentions(text, refString(p)))) ids.add(id);
    const tokens = new Set((text.match(/\b(?:wf_|function:)[A-Za-z0-9_-]*[A-Za-z0-9]/g) ?? []));
    return { ids: [...ids], unknown: [...tokens].filter((x) => !ids.has(x) && !ids.has(x.replace(/^function:/, ""))) };
  }

  /** What an agent on a schedule would run. Its instructions are free text: what they don't name is said, never taken as nothing. */
  schedule(schedule: { id: string; name: string; prompt: string }, into?: WouldRun): WouldRun {
    const { ids, unknown } = this.named(schedule.prompt);
    const run = this.reach(ids, into);
    for (const id of unknown) run.unchecked.push({ id, why: `the Clay schedule "${schedule.name}" names ${id}, which no play here made` });
    if (!ids.length && !unknown.length) run.unchecked.push({ id: schedule.id, why: `the Clay schedule "${schedule.name}" names no workflow Greenware knows, so what it runs isn't known` });
    return run;
  }

  /** What a command nobody here knows may start: any play that went live. */
  anything(command: string): WouldRun {
    return { ids: new Set(this.claims.byId.keys()), direct: new Set(), unread: new Set(), unchecked: [{ id: command, why: `Greenware doesn't know what \`clay ${command}\` starts` }] };
  }

  /** Everything a start runs, by its play or its name in Clay. */
  names(run: WouldRun): string[] {
    return [...run.ids].flatMap((id) => {
      const plays = [...(this.claims.byId.get(id) ?? []).map(refString), ...this.claims.lost.filter((x) => x.workflowIds.includes(id)).map((x) => x.ref)];
      return plays.length ? [...new Set(plays)] : [`"${this.map.names.get(id) ?? id}" (${id})`];
    });
  }

  /** The workflows that would run and call this one, directly or through another. */
  private between(run: WouldRun, id: string): string[] {
    const ids = [...run.ids].filter((x) => x !== id && reachedFrom(this.map, x, this.own()).ids.has(id));
    return this.names({ ...run, ids: new Set(ids) });
  }

  check(run: WouldRun): ListCheck {
    const blocked = new Map<string, Block>();
    const unchecked = new Map(run.unchecked.map((x) => [x.id, x]));
    const settled = new Set<string>();
    let unowned = run.unchecked.length > 0;
    for (const id of run.ids) {
      const plays = this.claims.byId.get(id) ?? [];
      const lost = this.claims.lost.filter((x) => x.workflowIds.includes(id) && !plays.some((p) => refString(p) === x.ref));
      const now = liveNow(this.f, this.client, this.read, id, this.map);
      const about = now?.versions.length ? { workflowId: id, version: versionOf(now.versions), lists: savedLists(this.f, this.client) } : undefined;
      /** Nobody can check it here: asked, unless a person said yes to this version and these lists before. */
      const ask = (key: string, what: string, why: string): boolean => {
        const before = about && listCheckOf(this.f, this.client, about);
        if (before) settled.add(saidBefore(what, before));
        else unchecked.set(key, { id: key, why, ...about });
        return !before;
      };
      if (!plays.length && !lost.length && ask(id, `"${this.map.names.get(id) ?? id}" (${id})`, this.whose(id))) unowned = true;
      for (const x of lost) ask(x.ref, x.ref, `${x.ref} would run, and which opt-out lists it holds isn't known: ${x.why}`);
      for (const play of plays) {
        const { block, unknown, settled: before } = listAnswer(this.f, play, id, now);
        if (before) settled.add(before);
        if (unknown) unchecked.set(id, { id, ...unknown });
        if (!block) continue;
        // Nothing updates a retired play, so one that is off too must not hold up a workflow that only calls it.
        const off = play.status === "retired" && this.map.whole && !this.map.live.some((w) => w.id === id);
        const via = this.between(run, id);
        if (off && !run.direct.has(id)) unchecked.set(id, { id, why: `${block.ref} is retired and unpublished, and ${block.why}. Not confirmed that a call can't start it`, lists: savedLists(this.f, this.client) });
        else blocked.set(block.ref, { ...block, ...(via.length ? { via } : {}) });
      }
    }
    // A workflow no readable play claims may be the one a damaged record is about.
    if (unowned) for (const x of this.claims.lost) if (!x.workflowIds.length) unchecked.set(x.ref, { id: x.ref, why: `that may be ${x.ref}'s workflow, and nobody can tell: ${x.why} (gw doctor says how to put it right)` });
    // Which play a damaged pause was of may not be known either: then it may be any of them.
    const paused = this.pauses.filter((x) => (x.workflowId ? run.ids.has(x.workflowId) : run.ids.size > 0)).map((x) => ({ ref: x.ref, why: x.why, pause: x.pause, ...(x.half ? { half: x.half } : {}) }));
    // What a person can open and compare comes first.
    const named = (x: Unchecked) => Number(namedLists(x.why, true).length > 0);
    return { blocked: [...blocked.values()], unchecked: [...unchecked.values()].sort((a, b) => named(b) - named(a)), paused, ...(settled.size ? { settled: [...settled] } : {}) };
  }

  private whose(id: string): string {
    const name = this.map.names.get(id) ?? id;
    let play: string | null = null;
    try {
      play = workflowOwner(this.f, this.client, id);
    } catch {}
    return `"${name}" (${id}) ${play ? `is ${play}'s, which has no signed record of what it published` : "wasn't made by a play here"}`;
  }
}

/**
 * The arguments with the JSON of `--input` in them, inline, however it was given; the last one counts, as for Clay. What
 * is checked is what is sent: a file is read once, here. Only a schedule's and a signal's input is checked.
 */
function withInput(path: readonly string[], args: string[]): string[] {
  if (path[0] !== "schedules" && path[0] !== "signals") return args;
  let raw: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (i >= path.length && a === "--input") raw = args[++i] ?? "";
    else if (i >= path.length && a.startsWith("--input=")) raw = a.slice(8);
    else rest.push(a);
  }
  if (raw === undefined) return args;
  const whose = `the ${path[0].slice(0, -1)}'s --input`;
  const text = raw.trim();
  let body: unknown;
  try {
    body = JSON.parse(/^[{[]/.test(text) ? text : readFileSync(text, "utf8"));
  } catch (e) {
    throw new StartRefused(`Can't read ${whose} to check what it would start: ${(e as Error).message}. Pass inline JSON or a readable file. No action was performed.`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new StartRefused(`${whose[0]!.toUpperCase()}${whose.slice(1)} isn't a JSON object. No action was performed.`);
  return [...rest, "--input", JSON.stringify(body)];
}

/** A command that may start something was refused before it was sent. */
export class StartRefused extends FactoryError {}

/** What a person has to answer at a terminal first. No flag answers it: a script could repeat a flag it read in the refusal. */
export class PersonNeeded extends StartRefused {
  constructor(readonly lines: string[], readonly questions: string[], /** Fingerprint of what was shown, so a yes covers only that. */ readonly shown: string) {
    super(visible(`${lines.length ? `${lines.join(" ")} ` : ""}A person says yes to this at a terminal: ask the user to run the command in their own terminal and answer there. No action was performed.`));
  }
}

/** Commands after which no play runs that couldn't before, and none reaches anyone new; and why. Every other command is checked. */
export const STARTS_NOTHING: Readonly<Record<string, string>> = {
  "signals create": "made paused: --activate is refused",
  "signals pause": "stops it",
  "signals delete": "stops it",
  "schedules delete": "stops it",
  "workflows alerts create": "an alert only tells people about runs",
  "workflows alerts update": "an alert only tells people about runs",
  "workflows alerts delete": "an alert only tells people about runs",
  "workflows alerts subscribe": "an alert only tells people about runs",
  "workflows nodes delete": "only in an unpublished draft (clayx)",
  "workflows ensure-audience-writeback": "changes the draft only",
  "routines update": "renames or describes it",
  "audiences archive": "refused while anything uses it",
  "audiences fields delete": "refused while a saved audience filters on it",
};
/** Options that only name, describe or place something: a command with nothing else starts nothing. */
const ONLY_NAMES: Readonly<Record<string, readonly string[]>> = {
  "signals update": ["--name", "--intent"],
  "audiences update": ["--name", "--description", "--intent"],
  "audiences fields update": ["--entity-type", "--name", "--description", "--hidden", "--order", "--intent"],
};

/** Whether a command changes nothing about who runs or who is reached, by its words alone. */
export function startsNothing(path: readonly string[], args: readonly string[]): boolean {
  const command = path.join(" ");
  if (Object.hasOwn(STARTS_NOTHING, command) || classify([...args]).help) return true;
  const only = Object.hasOwn(ONLY_NAMES, command) ? ONLY_NAMES[command]! : null;
  return !!only && argParts([...args], path.length).given.every(([flag]) => only.includes(flag));
}

/**
 * The one answer to "after this command, which plays can run that couldn't before, or whom can they now reach?". Null:
 * none. A command it doesn't know may start any of them. `args`: as they are sent, with the JSON of `--input` in them.
 */
function startsAfter(s: Reads, guard: ListGuard, map: LiveMap, path: readonly string[], args: string[]): WouldRun | null {
  if (startsNothing(path, args)) return null;
  const command = path.join(" ");
  const id = args[path.length] ?? "";
  const reach = (ids: Iterable<string>) => {
    const all = [...ids];
    return all.length ? guard.reach(all) : null;
  };
  switch (command) {
    case "schedules create":
    case "schedules update": {
      const at = args.indexOf("--input", path.length);
      if (at < 0) return null; // Clay refuses it: there is nothing to change.
      const body = JSON.parse(args[at + 1]!) as Record<string, unknown>;
      let was: Record<string, unknown> = {};
      if (command === "schedules update") {
        if (body.status === "paused") return null;
        // Only what this command itself ends is over: a later end date runs a completed schedule again.
        if (body.status === "completed" && body.scheduleConfig === undefined) return null;
        const found = pages(s.clay.read, ["schedules", "list"]).rows.find((x) => x.id === id);
        if (!found) throw new StartRefused(`Clay lists no schedule ${id} for this login, so what it would start can't be checked. No action was performed.`);
        if (found.status === "paused" && body.status === undefined && body.scheduleConfig === undefined) return null;
        was = found;
      }
      const next = { ...was, ...body } as { name?: unknown; prompt?: unknown };
      return guard.schedule({ id: id && !id.startsWith("-") ? id : "(new)", name: String(next.name ?? "new schedule"), prompt: String(next.prompt ?? "") });
    }
    case "signals resume":
    case "signals update": {
      const signal = s.clay.read(["signals", "get", id]) as { runStatus?: unknown; signal?: { id?: unknown } } | undefined;
      const watch = signal?.signal?.id;
      if (typeof watch !== "string" || !watch) throw new FactoryError(`Clay doesn't say which events the signal ${id} sends`);
      if (command === "signals update" && signal?.runStatus === "Paused") return null;
      return reach(startedBy(s, watch, "signal"));
    }
    case "audiences update": {
      const target = argParts(args, path.length).positionals[0];
      if (!target) return null; // refused for want of an id
      const ids = startedBy(s, target, "audience");
      // A step can read an audience too, and a signal that watches one starts what listens to the signal.
      for (const [wf, graphs] of map.graphs) if (strings(graphs).some((x) => mentions(x, target))) ids.add(wf);
      for (const x of pages(s.clay.read, ["signals", "list"]).rows) {
        if (x.runStatus === "Paused" || !strings(x.input).includes(target)) continue;
        const watch = (x.signal as { id?: unknown } | undefined)?.id;
        if (typeof watch !== "string" || !watch) throw new FactoryError(`Clay doesn't say which events the signal ${String(x.id)} sends`);
        for (const wf of startedBy(s, watch, "signal")) ids.add(wf);
      }
      return reach(ids);
    }
    case "routines create":
    case "workflows groups publish-as-function": {
      const target = actionTarget([...path], args)?.id;
      return reach(target ? [target] : []); // without an id clayx refuses it
    }
    default:
      return guard.anything(command);
  }
}

export interface StartAnswer {
  /** Ids given with `--acknowledge-unowned`. */
  acknowledged?: readonly string[];
  /** `PersonNeeded.shown`, once a person said yes to each of its questions. */
  agreed?: string;
  /** Prints what is said without a question. */
  say?: (line: string) => void;
}

/** What a command would start, checked: blocked ones are refused here, and the rest is for the caller to say or ask. */
function checkedReach(f: Factory, client: string, who: string, path: readonly string[], args: string[]): (Asked & { runs: string[] }) | null {
  if (startsNothing(path, args)) return null;
  const s = new Reads(f, { client, id: "-" }, who);
  const unread = (why: string) => new StartRefused(visible(`Couldn't read what \`clay ${path.join(" ")}\` would start, so nobody can tell which opt-out lists would be used: ${why}. No action was performed.`));
  let after: ReturnType<typeof startsAfter>;
  let guard: ListGuard;
  try {
    const map = readMapSync(s);
    guard = new ListGuard(f, client, map, s.clay.read);
    after = startsAfter(s, guard, map, path, args);
  } catch (e) {
    throw e instanceof StartRefused ? e : unread((e as Error).message);
  }
  if (!after) return null;
  if (s.unread.length) throw unread(s.unread[0]!);
  const { blocked, unchecked, paused } = guard.check(after);
  if (blocked.length) throw new StartRefused(visible(`${blocked.map((x) => `${x.ref}: ${x.why}${x.next ? `. Fix it: ${x.next}` : ""}`).join("; ")}. No action was performed.`));
  return { unchecked, paused, runs: guard.names(after) };
}

/** What a person has to know, and say yes to, before something starts. */
type Asked = Pick<ListCheck, "unchecked" | "paused">;
/** What it means when the answer is wrong, and what to compare. */
export function listRisk(f: Factory, client: string, all: ReadonlyArray<Pick<Unchecked, "why" | "gone">>): string {
  const unchecked = all.filter((x) => !x.gone);
  if (!unchecked.length) return "";
  const saved = suppressionLists(f, client);
  if (!saved.length) return `No opt-out list is saved for ${client}, so there is none to compare it with: if it holds one, nobody here can tell whether that is current.`;
  const named = [...new Set(unchecked.flatMap((x) => namedLists(x.why, true)))].filter((x) => saved.includes(x));
  const lists = named.length ? named : saved;
  const files = lists.length > 3 ? `the files in clients/${client}/suppression/` : lists.map((x) => `clients/${client}/suppression/${x}.py`).join(", ");
  return `If it holds an old list, people who opted out will be contacted.${files ? ` Compare the step with ${files}.` : ""}`;
}
const askedLines = (f: Factory, client: string, { unchecked, paused }: Asked) => [
  ...(unchecked.length ? [`Opt-out lists not checked: ${unchecked.map((x) => x.why).join("; ")}.`, listRisk(f, client, unchecked)].filter(Boolean) : []),
  ...(paused.length ? [`Paused by a person: ${paused.map((x) => x.why).join("; ")}.`] : []),
];
/** The one question about all of it. It names each paused play: that is the only yes that starts one here. */
function askedQuestion({ unchecked, paused }: Asked): string[] {
  const names = paused.map((x) => x.ref).join(", ");
  if (!unchecked.length && !names) return [];
  const start = names ? `start ${names} though ${paused.length === 1 ? "it is" : "they are"} paused?` : "start it?";
  return [unchecked.length ? `Did you check those opt-out lists yourself, and ${start}` : start[0]!.toUpperCase() + start.slice(1)];
}

/** Keeps each yes that is about a live version, so the same start asks nothing next time. */
export function rememberYes(f: Factory, client: string, unchecked: readonly Unchecked[]): void {
  for (const { workflowId, version, lists, why } of unchecked) if (workflowId && version && lists) rememberListCheck(f, client, { workflowId, version, lists }, why);
}

function ask(f: Factory, client: string, unchecked: readonly Unchecked[], lines: string[], questions: string[], about: unknown, agreed: string | undefined): void {
  if (!questions.length) return;
  const shown = sha256([canonical({ lines, questions, about, unchecked })]);
  if (agreed !== shown) throw new PersonNeeded(lines, questions, shown);
  rememberYes(f, client, unchecked);
}

/**
 * Holds every `gw action` to the same check as `gw resume`: refused while a play that could run holds an old opt-out
 * list, with no override. Whose a thing is, and whether an unchecked list is fine or a paused play may run, are two
 * questions, and only a person at a terminal answers them. Returns the arguments to send.
 */
export function checkedStart(f: Factory, ref: PlayRef, path: readonly string[], args: string[], answer: StartAnswer = {}): string[] {
  if (classify([...args]).help) return args;
  const send = withInput(path, args);
  const got = checkedReach(f, ref.client, "gw action", path, send);
  if (!got) return send;
  const lines = askedLines(f, ref.client, got);
  // A new schedule is paused as soon as it is made: starting it later asks.
  if (path.join(" ") === "schedules create") {
    for (const l of lines) answer.say?.(visible(l));
    return send;
  }
  const ids = answer.acknowledged ?? [];
  ask(f, ref.client, got.unchecked, lines, [
    ...(ids.length ? [`Did you check in Clay that ${ids.map(visible).join(", ")} ${ids.length === 1 ? "is" : "are"} the client's, and do you mean to change ${ids.length === 1 ? "it" : "them"}?`] : []),
    ...askedQuestion(got),
  ], send, answer.agreed);
  return send;
}

/** What a person is told before the filter of a saved audience changes under live plays. Throws while one of them holds an old opt-out list. */
export function audienceReach(f: Factory, client: string, who: string, args: string[]): { lines: string[]; questions: string[]; unchecked: Unchecked[] } {
  const got = checkedReach(f, client, who, ["audiences", "update"], args);
  if (!got) return { lines: [], questions: [], unchecked: [] };
  return { lines: [`Live plays and workflows this audience starts or feeds, which would reach whoever it now holds: ${got.runs.join(", ")}.`, ...askedLines(f, client, got)], questions: ["Change who they reach?", ...askedQuestion(got)], unchecked: got.unchecked };
}

/** `gw clay audiences update` by a person: free to do while nothing live uses the audience; otherwise checked, and asked. */
export function checkedAudienceUpdate(f: Factory, client: string, args: string[], agreed?: string): void {
  const { lines, questions, unchecked } = audienceReach(f, client, "gw clay", args);
  ask(f, client, unchecked, lines, questions, args, agreed);
}

/** A draft about to go live. */
export interface GoingLive {
  workflowId: string;
  edits: readonly GoLiveEdit[];
  /** The version that was tested. */
  version: string;
  /** Why nobody can tell which opt-out lists some of its own steps hold (freeze.ts draftLists). */
  unknown: readonly string[];
  /** The command that sends the play back to Build, with what Build is told. */
  back: (comment: string) => string;
}

/**
 * The workflows a draft calls, checked as if it started them: the lists each one's play holds, whether a person paused
 * it, and what those call in turn. A workflow's id is a whole value in the draft, wherever Clay keeps it, or in what a
 * go-live edit puts there. A table function (`t_…`) isn't a play, holds no list of its own, and isn't asked about.
 * Throws when Clay can't be read.
 */
export function draftCalls(f: Factory, play: PlayRef, who: string, workflowId: string, edits: readonly GoLiveEdit[] = []): ListCheck {
  const s = new Reads(f, play, who);
  const graph = s.clay.read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const called = calledFunctions(graph).filter((c) => c.kind === "workflow_function").map((c) => c.id);
  const named = [...strings(graph), ...strings(edits.map((e) => e.to))].map(bareId).filter((x) => /^wf_[A-Za-z0-9_-]+$/.test(x));
  const ids = new Set([...called, ...named].filter((id) => id !== workflowId));
  if (!ids.size) return { blocked: [], unchecked: [], paused: [] };
  const map = readMapSync(s);
  const guard = new ListGuard(f, play.client, map, s.clay.read);
  const run = guard.reach(ids);
  if (s.unread.length) throw new FactoryError(s.unread[0]!);
  return guard.check(run);
}

/** What a person has to do about a called play on an old list: it first, then whatever calls it on the way, then this one. */
function fixCalls(client: string, x: Block): string {
  const via = (x.via ?? []).map((v) => (v.startsWith('"') ? `${v} calls it: change that in Clay to call the new one` : `${v} calls it, so it needs a new version too: gw idea ${client} ${quoted(`change ${v}: call the updated ${x.ref}`)}`));
  return [`${x.ref}: ${x.why}${x.next ? `. Fix it: ${x.next}` : ""}`, ...via].join(". Then ");
}

/** The id a yes to the draft's own lists is kept under. */
export const ownLists = (play: PlayRef) => `lists:${refString(play)}`;

/** Why a draft may not go live now, or what a person has to say yes to first. */
function goingProblem(f: Factory, play: PlayRef, who: string, x: GoingLive): Asked & { why?: string; unread?: true } {
  const own = x.unknown.length ? [{ id: ownLists(play), why: `${refString(play)}: ${x.unknown.join("; ")}`, version: x.version, lists: savedLists(f, play.client) }] : [];
  let calls: ListCheck;
  try {
    calls = draftCalls(f, play, who, x.workflowId, x.edits);
  } catch (e) {
    return { why: visible(`couldn't read what this workflow calls, so nobody can tell which opt-out lists would be used: ${(e as Error).message}. Try again once Clay answers`), unread: true, unchecked: own, paused: [] };
  }
  const asked = { unchecked: [...own, ...calls.unchecked], paused: calls.paused };
  if (!calls.blocked.length) return asked;
  return { why: visible(`it calls a workflow that would run on an old opt-out list. ${calls.blocked.map((b) => fixCalls(play.client, b)).join("; ")}. Once that is live, Build makes this one call it: ${x.back("call the updated workflow")}`), ...asked };
}

/** What the signed approval keeps of a yes. */
const saidYes = ({ unchecked, paused }: Asked): Unchecked[] => [...unchecked.map(({ id, why, version, lists }) => ({ id, why, ...(version ? { version } : {}), ...(lists ? { lists } : {}) })), ...paused.map((x) => ({ id: `paused:${x.ref}`, why: x.why, version: x.pause }))];

/**
 * Gate B: refuses while something the draft calls holds an old opt-out list, with no override. Everything nobody here can
 * check, and every paused play it calls, is one question to a person at a terminal. Returns what they said yes to, for the
 * signed approval.
 */
export function approveGoingLive(f: Factory, play: PlayRef, x: GoingLive, agreed?: string): Unchecked[] {
  const got = goingProblem(f, play, "gw approve", x);
  if (got.why) throw new StartRefused(`Gate B: ${got.why}. Nothing was approved.`);
  const names = got.paused.map((p) => p.ref).join(", ");
  const publish = names ? `publish a workflow that calls ${names} though ${got.paused.some((p) => p.half) ? "a pause or resume didn't finish" : `${got.paused.length === 1 ? "it is" : "they are"} paused`}?` : "publish this workflow?";
  ask(f, play.client, got.unchecked, askedLines(f, play.client, got), got.unchecked.length ? [`Did you check those opt-out lists yourself, and ${publish}`] : names ? [publish[0]!.toUpperCase() + publish.slice(1)] : [], saidYes(got), agreed);
  return saidYes(got);
}

type Approved = ReadonlyArray<Omit<Unchecked, "workflowId">>;

/** Everything the approval doesn't name as it is now: another version, a list saved again or a play paused again since the yes isn't what was approved. */
function notApproved({ unchecked, paused }: Asked, approved: Approved): Asked | null {
  const has = (u: Omit<Unchecked, "why">) => approved.some((a) => a.id === u.id && a.version === u.version && canonical(a.lists ?? null) === canonical(u.lists ?? null));
  const open = { unchecked: unchecked.filter((u) => !has(u)), paused: paused.filter((p) => !approved.some((a) => a.id === `paused:${p.ref}` && a.version === p.pause)) };
  return open.unchecked.length || open.paused.length ? open : null;
}

/**
 * A function Clay holds for approval: `old`, why it must not go live as it was submitted, and `unknown`, what the person
 * who decides in Clay has to check first, because Gate B's approval doesn't name it.
 */
export function submittedProblem(f: Factory, play: PlayRef, x: GoingLive, approved: Approved = []): { old?: string; unknown?: string } {
  const got = goingProblem(f, play, "gw run", x);
  const open = notApproved(got, approved);
  const unknown = [...(got.unread ? [got.why!] : []), ...(open ? [askedLines(f, play.client, open).join(" ")] : [])].join(". ");
  return { ...(got.why && !got.unread ? { old: got.why } : {}), ...(unknown ? { unknown: visible(unknown) } : {}) };
}

/** Publish: the same check again, just before anything is sent. What needed a yes must be what Gate B's approval names. */
export function publishProblem(f: Factory, play: PlayRef, x: GoingLive, approved: Approved = []): string | null {
  const got = goingProblem(f, play, "gw run", x);
  if (got.why) return got.why;
  const open = notApproved(got, approved);
  if (!open) return null;
  // Build reads this comment, so it says what is so: its own lists may have to go in again, and nothing else is Build's to change.
  const about = [...open.unchecked.map((u) => u.id).filter((id) => id !== ownLists(play)), ...open.paused.map((p) => `${p.ref}, ${p.half ? "of which a pause or resume didn't finish" : "which is paused"}`)].join(", ");
  const comment = [...(open.unchecked.some((u) => u.id === ownLists(play)) ? ["put the opt-out lists in as they are saved now, and Gate B asks a person about them"] : []), ...(about ? [`no change needed for ${about}: Gate B asks a person about ${open.unchecked.length + open.paused.length > 1 ? "them" : "it"}`] : [])].join("; ");
  return visible(`${askedLines(f, play.client, open).join(" ")} Nobody said yes to that at Gate B, as it stands now. This sends it through Build and Verify again, and Gate B then asks you at a terminal: ${x.back(comment)}`);
}
