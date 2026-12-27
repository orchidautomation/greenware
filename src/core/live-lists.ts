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
import { isUnread, livePlays, targetOf } from "./live-plays.ts";
import { type LiveMap, mentions, pages, reachedFrom, readMapSync, Reads, says, startedBy, strings } from "./live-starts.ts";
import { heldLists } from "./held-lists.ts";
import { buildsFunction } from "./pipeline.ts";
import { listPlays, listPlaysWithProblems, playDir, type PlayRef, refString } from "./play.ts";
import { quoted } from "./printable.ts";
import { visible } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import { playSnapshot } from "./snapshot.ts";
import { planSuppressionHashes, suppressionListDrift } from "./suppression.ts";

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
}

/** Something that would run, and whose lists nobody can check here: a person decides. */
export interface Unchecked {
  id: string;
  why: string;
}

export interface ListCheck {
  blocked: Block[];
  unchecked: Unchecked[];
}

/** The play that brings a live workflow's list up to date: a change to a live play is a new play, approved like any other. */
export const updateListCommand = (client: string, ref: string, list: string) => `gw idea ${client} ${quoted(`change ${ref}: use the updated ${list} suppression list`)}`;

/** Which plays run which workflow, by their records. `lost`: a play that published something, and nobody can tell what. */
interface Claims {
  byId: Map<string, PlayState[]>;
  lost: Array<{ ref: string; why: string }>;
}

/** Plays that published something, whose record of it can't be used. */
export function lostPlays(f: Factory, client: string): Claims["lost"] {
  return [
    ...livePlays(f, client).flatMap((x) => (isUnread(x) && !x.live ? [{ ref: x.ref, why: x.problem }] : [])),
    ...listPlaysWithProblems(f, client).problems.filter((x) => existsSync(join(playDir(f, x.ref), "published.json"))).map((x) => ({ ref: refString(x.ref), why: "its state.json can't be read" })),
  ];
}

function claims(f: Factory, client: string): Claims {
  const byId = new Map<string, PlayState[]>();
  const claim = (id: string, play: PlayState) => byId.set(id, [...(byId.get(id) ?? []), play]);
  const recorded = new Set<string>();
  for (const x of livePlays(f, client)) {
    recorded.add(x.ref);
    const live = targetOf(x);
    if (live) claim(live.workflowId, x.play);
  }
  // One that went live, and stopped before Publish recorded it: the signed snapshot still names its workflow.
  for (const play of listPlays(f, client)) {
    const id = recorded.has(refString(play)) ? null : playSnapshot(f, play).snap?.workflowId;
    if (id) claim(id, play);
  }
  return { byId, lost: lostPlays(f, client) };
}

/** Why a play may not start on the lists saved now, or null. `steps`: its live versions, as read from Clay. */
export function listBlock(f: Factory, play: PlayState, workflowId: string, steps: readonly unknown[] = []): Block | null {
  const ref = refString(play);
  const rebuild = `gw idea ${play.client} ${quoted(`change ${ref}: rebuild it with the current opt-out lists`)}`;
  try {
    const { snap, problem } = playSnapshot(f, play, buildsFunction(play.deliverable) ? undefined : workflowId);
    if (problem) return { ref, why: `${problem}, so nobody can tell which opt-out lists it holds`, next: rebuild };
    const old = suppressionListDrift(f, play, snap?.suppressionHashes);
    if (old.length) return { ref, why: `${old.length === 1 ? "an opt-out list" : "opt-out lists"} changed since it went live (${old.map((x) => `"${x}"`).join(", ")}), and it still holds the old one: starting it contacts people on the new list`, next: updateListCommand(play.client, ref, old[0]!) };
    if (snap?.suppressionHashes) return null;
    // Built before Build recorded a function's lists: its live steps are compared with what is saved.
    if (buildsFunction(play.deliverable)) {
      const why = steps.length ? [...new Set(steps.flatMap((g) => heldLists(f, play, g).errors))].join("; ") : "no record says which opt-out lists it holds, and Clay didn't show its live steps";
      return why ? { ref, why, next: rebuild } : null;
    }
    const lists = Object.keys(planSuppressionHashes(f, play));
    if (lists.length) return { ref, why: `no record says which version of ${lists.map((x) => `"${x}"`).join(", ")} it holds`, next: updateListCommand(play.client, ref, lists[0]!) };
    return existsSync(join(playDir(f, play), "plan.md")) ? null : { ref, why: "its plan.md is missing, so nobody can tell which opt-out lists it uses", next: rebuild };
  } catch (e) {
    return { ref, why: `which opt-out lists it holds couldn't be read: ${(e as Error).message}`, next: rebuild };
  }
}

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
  constructor(private readonly f: Factory, private readonly client: string, private readonly map: LiveMap) {
    this.claims = claims(f, client);
  }

  /** What starting these workflows runs. A play's workflow counts though Clay says it isn't published: that isn't proof a call can't start it. */
  reach(ids: Iterable<string>, into: WouldRun = { ids: new Set(), direct: new Set(), unread: new Set(), unchecked: [] }): WouldRun {
    for (const id of ids) {
      into.direct.add(id);
      const runs = reachedFrom(this.map, id, this.claims.byId.keys());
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
      const plays = this.claims.byId.get(id) ?? [];
      return plays.length ? plays.map(refString) : [`"${this.map.names.get(id) ?? id}" (${id})`];
    });
  }

  check(run: WouldRun): ListCheck {
    const blocked = new Map<string, Block>();
    const unchecked = new Map(run.unchecked.map((x) => [x.id, x]));
    let unowned = run.unchecked.length > 0;
    for (const id of run.ids) {
      const plays = this.claims.byId.get(id) ?? [];
      if (!plays.length) {
        unowned = true;
        unchecked.set(id, { id, why: this.whose(id) });
      }
      for (const play of plays) {
        const block = listBlock(this.f, play, id, this.map.graphs.get(id));
        if (!block) continue;
        // Nothing updates a retired play, so one that is off too must not hold up a workflow that only calls it.
        const off = play.status === "retired" && this.map.whole && !this.map.live.some((w) => w.id === id);
        if (off && !run.direct.has(id)) unchecked.set(id, { id, why: `${block.ref} is retired and unpublished, and ${block.why}. Not confirmed that a call can't start it` });
        else blocked.set(block.ref, block);
      }
    }
    // A workflow no readable play claims may be the one a damaged record is about.
    if (unowned) for (const x of this.claims.lost) blocked.set(x.ref, { ref: x.ref, why: `it may start too, and nobody can tell which opt-out lists it holds: ${x.why}`, next: "gw doctor" });
    return { blocked: [...blocked.values()], unchecked: [...unchecked.values()] };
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

/** The JSON a command sends with `--input`, inline or from a file; the last one counts, as for Clay. */
function inputOf(args: readonly string[], from: number): { body: Record<string, unknown>; args: string[] } | null {
  let raw: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (i >= from && a === "--input") raw = args[++i];
    else if (i >= from && a.startsWith("--input=")) raw = a.slice(8);
    else rest.push(a);
  }
  if (raw === undefined) return null;
  const text = raw.trim();
  let body: unknown;
  try {
    body = JSON.parse(/^[{[]/.test(text) ? text : readFileSync(text, "utf8"));
  } catch (e) {
    throw new StartRefused(`Can't read the schedule's --input to check what it would start: ${(e as Error).message}. Pass inline JSON or a readable file. No action was performed.`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new StartRefused("The schedule's --input isn't a JSON object. No action was performed.");
  // Sent as it was read: a file changed in between can't carry something nobody checked.
  return { body: body as Record<string, unknown>, args: [...rest, "--input", JSON.stringify(body)] };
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
 * none. A command it doesn't know may start any of them. `send`: the arguments the answer is about.
 */
function startsAfter(s: Reads, guard: ListGuard, map: LiveMap, path: readonly string[], args: string[]): { send: string[]; run: WouldRun } | null {
  if (startsNothing(path, args)) return null;
  const command = path.join(" ");
  const id = args[path.length] ?? "";
  const reach = (ids: Iterable<string>) => {
    const all = [...ids];
    return all.length ? { send: args, run: guard.reach(all) } : null;
  };
  switch (command) {
    case "schedules create":
    case "schedules update": {
      const input = inputOf(args, path.length);
      if (!input) return null; // Clay refuses it: there is nothing to change.
      const { body, args: send } = input;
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
      return { send, run: guard.schedule({ id: id && !id.startsWith("-") ? id : "(new)", name: String(next.name ?? "new schedule"), prompt: String(next.prompt ?? "") }) };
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
      return { send: args, run: guard.anything(command) };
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
function checkedReach(f: Factory, client: string, who: string, path: readonly string[], args: string[]): { send: string[]; unchecked: Unchecked[]; runs: string[] } | null {
  if (startsNothing(path, args)) return null;
  const s = new Reads(f, { client, id: "-" }, who);
  const unread = (why: string) => new StartRefused(visible(`Couldn't read what \`clay ${path.join(" ")}\` would start, so nobody can tell which opt-out lists would be used: ${why}. No action was performed.`));
  let after: ReturnType<typeof startsAfter>;
  let guard: ListGuard;
  try {
    const map = readMapSync(s);
    guard = new ListGuard(f, client, map);
    after = startsAfter(s, guard, map, path, args);
  } catch (e) {
    throw e instanceof StartRefused ? e : unread((e as Error).message);
  }
  if (!after) return null;
  if (s.unread.length) throw unread(s.unread[0]!);
  const { blocked, unchecked } = guard.check(after.run);
  if (blocked.length) throw new StartRefused(visible(`${blocked.map((x) => `${x.ref}: ${x.why}${x.next ? `. Fix it: ${x.next}` : ""}`).join("; ")}. No action was performed.`));
  return { send: after.send, unchecked, runs: guard.names(after.run) };
}

const notChecked = (list: Unchecked[]) => (list.length ? [`Opt-out lists not checked: ${list.map((x) => x.why).join("; ")}.`] : []);

function ask(lines: string[], questions: string[], about: unknown, agreed: string | undefined): void {
  if (!questions.length) return;
  const shown = sha256([canonical({ lines, questions, about })]);
  if (agreed !== shown) throw new PersonNeeded(lines, questions, shown);
}

/**
 * Holds every `gw action` to the same check as `gw resume`: refused while a play that could run holds an old opt-out
 * list, with no override. Whose a thing is, and whether an unchecked list is fine, are two questions, and only a person
 * at a terminal answers them. Returns the arguments to send.
 */
export function checkedStart(f: Factory, ref: PlayRef, path: readonly string[], args: string[], answer: StartAnswer = {}): string[] {
  const got = checkedReach(f, ref.client, "gw action", path, args);
  if (!got) return args;
  const lines = notChecked(got.unchecked);
  // A new schedule is paused as soon as it is made: starting it later asks.
  if (path.join(" ") === "schedules create") {
    for (const l of lines) answer.say?.(visible(l));
    return got.send;
  }
  const ids = answer.acknowledged ?? [];
  ask(lines, [
    ...(ids.length ? [`Did you check in Clay that ${ids.map(visible).join(", ")} ${ids.length === 1 ? "is" : "are"} the client's, and do you mean to change ${ids.length === 1 ? "it" : "them"}?`] : []),
    ...(lines.length ? ["Did you check those opt-out lists yourself, and start it?"] : []),
  ], got.send, answer.agreed);
  return got.send;
}

/** What a person is told before the filter of a saved audience changes under live plays. Throws while one of them holds an old opt-out list. */
export function audienceReach(f: Factory, client: string, who: string, args: string[]): string[] {
  const got = checkedReach(f, client, who, ["audiences", "update"], args);
  return got ? [`Live plays and workflows this audience starts or feeds, which would reach whoever it now holds: ${got.runs.join(", ")}.`, ...notChecked(got.unchecked)] : [];
}

/** `gw clay audiences update` by a person: free to do while nothing live uses the audience; otherwise checked, and asked. */
export function checkedAudienceUpdate(f: Factory, client: string, args: string[], agreed?: string): void {
  const lines = audienceReach(f, client, "gw clay", args);
  ask(lines, [
    ...(lines.length ? ["Change who they reach?"] : []),
    ...(lines.length > 1 ? ["Did you check those opt-out lists yourself?"] : []),
  ], args, agreed);
}

/**
 * The workflows a draft calls, checked as if it started them: the lists each one's play holds, and what those call in
 * turn. A workflow's id is a whole value in the draft, wherever Clay keeps it, or in what a go-live edit puts there. A
 * table function (`t_…`) isn't a play, holds no list of its own, and isn't asked about. Throws when Clay can't be read.
 */
export function draftCalls(f: Factory, play: PlayRef, who: string, workflowId: string, edits: readonly GoLiveEdit[] = []): ListCheck {
  const s = new Reads(f, play, who);
  const graph = s.clay.read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const called = calledFunctions(graph).filter((c) => c.kind === "workflow_function").map((c) => c.id);
  const named = [...strings(graph), ...strings(edits.map((e) => e.to))].map(bareId).filter((x) => /^wf_[A-Za-z0-9_-]+$/.test(x));
  const ids = new Set([...called, ...named].filter((id) => id !== workflowId));
  if (!ids.size) return { blocked: [], unchecked: [] };
  const map = readMapSync(s);
  const guard = new ListGuard(f, play.client, map);
  const run = guard.reach(ids);
  if (s.unread.length) throw new FactoryError(s.unread[0]!);
  return guard.check(run);
}

/** Why a draft that calls other workflows may not go live now, or what nobody could check. `back`: how the play gets a new version of a call. */
function callsProblem(f: Factory, play: PlayRef, who: string, workflowId: string, edits: readonly GoLiveEdit[], back: string): { why?: string; unchecked: Unchecked[] } {
  let calls: ListCheck;
  try {
    calls = draftCalls(f, play, who, workflowId, edits);
  } catch (e) {
    return { why: visible(`couldn't read what this workflow calls, so nobody can tell which opt-out lists would be used: ${(e as Error).message}. Try again once Clay answers`), unchecked: [] };
  }
  if (!calls.blocked.length) return { unchecked: calls.unchecked };
  return { why: visible(`it calls a workflow that would run on an old or unknown opt-out list. ${calls.blocked.map((x) => `${x.ref}: ${x.why}${x.next ? `. Fix it: ${x.next}` : ""}`).join("; ")}. Once that is live, Build makes this one call it: ${back}`), unchecked: calls.unchecked };
}

/**
 * Gate B: refuses while something the draft calls holds an old opt-out list, with no override, and asks a person at a
 * terminal about each one nobody here can check. Returns what they said yes to, for the signed approval.
 */
export function approveCalls(f: Factory, play: PlayRef, workflowId: string, edits: readonly GoLiveEdit[], back: string, agreed?: string): Unchecked[] {
  const { why, unchecked } = callsProblem(f, play, "gw approve", workflowId, edits, back);
  if (why) throw new StartRefused(`Gate B: ${why}. Nothing was approved.`);
  ask(notChecked(unchecked), unchecked.length ? ["Did you check those opt-out lists yourself, and publish a workflow that calls them?"] : [], unchecked, agreed);
  return unchecked;
}

/** Publish: the same check again, just before anything is sent. What nobody could check must be what Gate B's approval names. */
export function publishCalls(f: Factory, play: PlayRef, workflowId: string, edits: readonly GoLiveEdit[], back: string, approved: readonly { id: string }[] = []): string | null {
  const { why, unchecked } = callsProblem(f, play, "gw run", workflowId, edits, back);
  if (why) return why;
  const open = unchecked.filter((x) => !approved.some((a) => a.id === x.id));
  return open.length ? visible(`${notChecked(open).join(" ")} Nobody said yes to that at Gate B. Approve it again there, at a terminal: ${back}`) : null;
}
