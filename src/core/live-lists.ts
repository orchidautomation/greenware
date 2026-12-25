import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actionTarget, workflowOwner } from "../clay/actions.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { isUnread, livePlays, targetOf } from "./live-plays.ts";
import { type LiveMap, mentions, pages, reachedFrom, readMapSync, Reads, says } from "./live-starts.ts";
import { buildsFunction } from "./pipeline.ts";
import { listPlays, listPlaysWithProblems, playDir, type PlayRef, refString } from "./play.ts";
import { quoted, shellArg } from "./printable.ts";
import { visible } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import { playSnapshot } from "./snapshot.ts";
import { planSuppressionHashes, suppressionListDrift } from "./suppression.ts";

/**
 * The one check that nothing starts on an old opt-out list (ORCHID-762). Everything in gw that starts a workflow by
 * something other than Publish asks it: `gw resume`, and the `gw action` commands that start one (startDenial). It
 * looks at every workflow that would run, not only the play named: what a schedule's instructions name, and what each
 * of those calls. Publish has its own check, bound to Gate B (gates.ts, freeze.ts).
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
  /** What `--acknowledge-unowned` takes. */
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

/** Why a play may not start on the lists saved now, or null. */
export function listBlock(f: Factory, play: PlayState, workflowId: string): Block | null {
  const ref = refString(play);
  const rebuild = `gw idea ${play.client} ${quoted(`change ${ref}: rebuild it with the current opt-out lists`)}`;
  try {
    const { snap, problem } = playSnapshot(f, play, buildsFunction(play.deliverable) ? undefined : workflowId);
    if (problem) return { ref, why: `${problem}, so nobody can tell which opt-out lists it holds`, next: rebuild };
    const old = suppressionListDrift(f, play, snap?.suppressionHashes);
    if (old.length) return { ref, why: `${old.length === 1 ? "an opt-out list" : "opt-out lists"} changed since it went live (${old.map((x) => `"${x}"`).join(", ")}), and it still holds the old one: starting it contacts people on the new list`, next: updateListCommand(play.client, ref, old[0]!) };
    if (snap?.suppressionHashes) return null;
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
    // One name too many only means one more play to check.
    for (const w of this.map.live) if (says(text, w.name, 3)) ids.add(w.id);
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
        const block = listBlock(this.f, play, id);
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
    const name = this.map.live.find((w) => w.id === id)?.name ?? id;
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
    throw new FactoryError(`Can't read the schedule's --input to check what it would start: ${(e as Error).message}. Pass inline JSON or a readable file. No action was performed.`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new FactoryError("The schedule's --input isn't a JSON object. No action was performed.");
  // Sent as it was read: a file changed in between can't carry something nobody checked.
  return { body: body as Record<string, unknown>, args: [...rest, "--input", JSON.stringify(body)] };
}

/** `gw action` commands after which something may start that didn't before. */
export const STARTS = new Set(["schedules create", "schedules update", "routines create", "workflows groups publish-as-function", "signals resume"]);

/**
 * Holds a `gw action` that starts something to the same check as `gw resume`: refused while a play it would run holds
 * an old opt-out list, with no override. What nobody can check needs its id acknowledged. Returns the arguments to send.
 */
export function checkedStart(f: Factory, ref: PlayRef, path: readonly string[], args: string[], acknowledged: readonly string[] = []): string[] {
  const command = path.join(" ");
  if (!STARTS.has(command) || args.some((a) => a === "--help" || a === "-h")) return args;
  const s = new Reads(f, ref, "gw action");
  const must = <T>(what: string, fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      throw new FactoryError(`Couldn't read ${what}, so nobody can tell which opt-out lists would be used: ${(e as Error).message}. No action was performed.`);
    }
  };
  const id = args[path.length] ?? "";
  // Without a play on an old list there is nothing to hold back, and nothing to read Clay for. Only a schedule's
  // instructions can name something no play here made.
  const held = listPlays(f, ref.client).filter((p) => {
    const at = playSnapshot(f, p);
    return (at.snap || at.problem) && listBlock(f, p, at.snap?.workflowId ?? "");
  });
  const none = !held.length && !lostPlays(f, ref.client).length;
  let send = args;
  let run: (guard: ListGuard) => WouldRun;
  if (path[0] === "schedules") {
    const input = inputOf(args, path.length);
    if (!input) return args; // Clay refuses it: there is nothing to change.
    send = input.args;
    let was: Record<string, unknown> = { status: "active" };
    if (command === "schedules update") {
      if (input.body.status === "paused") return send;
      const found = must("the Clay schedules", () => pages(s.clay.read, ["schedules", "list"]).rows).find((x) => x.id === id);
      if (!found) throw new FactoryError(`Clay lists no schedule ${id} for this login, so what it would start can't be checked. No action was performed.`);
      was = found;
    }
    else if (none) return send;
    const next = { ...was, ...input.body } as { status?: unknown; name?: unknown; prompt?: unknown };
    if (next.status === "paused" || next.status === "completed") return send;
    run = (guard) => guard.schedule({ id: id || "(new)", name: String(next.name ?? "new schedule"), prompt: String(next.prompt ?? "") });
  } else {
    if (none) return args;
    if (command === "signals resume") {
      const rows = must("the client's signals", () => pages(s.clay.read, ["signals", "list"]).rows);
      const watch = (rows.find((x) => x.id === id)?.signal as { id?: unknown } | undefined)?.id;
      const ids = [id, ...(typeof watch === "string" ? [watch] : [])];
      const listens = held.flatMap((p) => {
        const snap = playSnapshot(f, p).snap;
        return snap && ids.some((x) => mentions(JSON.stringify(snap.triggerSettings ?? {}), x)) ? [snap.workflowId] : [];
      });
      if (!listens.length) return args;
      run = (guard) => guard.reach(listens);
    } else {
      const target = actionTarget([...path], args)?.id;
      if (!target) return args; // refused below for want of an id
      run = (guard) => guard.reach([target]);
    }
  }
  const map = readMapSync(s);
  if (s.unread.length) throw new FactoryError(`${visible(s.unread[0]!)}. So nobody can tell which opt-out lists would be used. No action was performed.`);
  const guard = new ListGuard(f, ref.client, map);
  const { blocked, unchecked } = guard.check(run(guard));
  if (blocked.length) throw new FactoryError(visible(`${blocked.map((x) => `${x.ref}: ${x.why}${x.next ? `. Fix it: ${x.next}` : ""}`).join("; ")}. No action was performed.`));
  // A new schedule is paused as soon as it is made, so only a play on an old list holds it back.
  const ask = command === "schedules create" ? [] : unchecked.filter((x) => !acknowledged.includes(x.id));
  if (ask.length) throw new FactoryError(visible(`Opt-out lists not checked: ${ask.map((x) => x.why).join("; ")}. If you checked them yourself, repeat with ${unchecked.map((x) => `--acknowledge-unowned ${shellArg(x.id)}`).join(" ")} before the --. No action was performed.`));
  return send;
}
