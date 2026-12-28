import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, FactoryError, loadClient } from "../core/factory.ts";
import { isSharedLedgerField } from "../core/field-budget.ts";
import { loadApproval } from "../core/gates.ts";
import { livePlay, signedWorkflows, targetOf } from "../core/live-plays.ts";
import { callersOf, Reads, sharedMap, startName, startsNow } from "../core/live-starts.ts";
import { readTriggers } from "../core/live-state.ts";
import { listPlaysWithProblems, playDir, playDirs, type PlayRef, readEvents, refString } from "../core/play.ts";
import { visible } from "../core/reasons.ts";
import type { PlayState } from "../core/schemas.ts";
import { loadSetup } from "../core/setup.ts";
import { recipeAudienceKeep } from "../core/audience-recipes.ts";
import { resourcesNow, saidAgainst } from "./answers.ts";
import { madeElsewhere, workflowLiveness } from "./liveness.ts";
import { type FactoryResource, loadResources, workflowScope } from "./resources.ts";

type TargetKind = "audience" | "field" | "signal" | "schedule" | "workflow";

/** Every person action, and the kind of resource its first argument names (null: it creates one). */
const PERSON_ACTIONS: Record<string, TargetKind | null> = {
  "signals create": null, "signals update": "signal", "signals pause": "signal", "signals resume": "signal", "signals delete": "signal",
  "schedules create": null, "schedules update": "schedule", "schedules delete": "schedule",
  "workflows alerts create": "workflow", "workflows alerts update": "workflow", "workflows alerts delete": "workflow", "workflows alerts subscribe": "workflow",
  "workflows nodes delete": "workflow",
  "workflows ensure-audience-writeback": "workflow", "workflows groups publish-as-function": "workflow",
  "routines create": "workflow", "routines update": "workflow",
  "audiences archive": "audience", "audiences fields update": "field", "audiences fields delete": "field",
};

export function isPersonAction(path: string[]): boolean {
  return path.join(" ") in PERSON_ACTIONS;
}

/** Verbs that remove or hide something a published workflow may read or write. */
export const DESTRUCTIVE_ACTIONS = new Set(["audiences archive", "audiences fields update", "audiences fields delete"]);

/** The id a confirmed action targets (the workflow, for alerts, routines and writeback), or undefined for a create. */
export function actionTarget(path: string[], args: string[]): { kind: TargetKind; id: string | undefined } | null {
  const kind = PERSON_ACTIONS[path.join(" ")];
  if (!kind) return null;
  const words = args.slice(path.length, path.length + 2);
  const id = path[0] === "routines" ? words.map((w) => /^(?:workflow:)?(wf_[A-Za-z0-9_-]+)$/.exec(w)?.[1]).find(Boolean) : words[0];
  return { kind, id: id && !id.startsWith("-") ? id : undefined };
}

/** The play that owns a workflow: its registry entry, else the snapshot or build a play's signed records name. */
export function workflowOwner(f: Factory, clientId: string, id: string): string | null {
  const client = loadClient(f, clientId);
  const listed = loadResources(f, client).find((r) => r.kind === "workflow" && r.id === id)?.play;
  if (listed) return listed;
  for (const other of playDirs(f, clientId)) if (workflowScope(f, client, other).ids.has(id)) return refString(other);
  return null;
}

/** `also`: what the play would take besides, once a person confirms it. */
export function ownedResources(f: Factory, ref: PlayRef, also: FactoryResource[] = []) {
  const client = loadClient(f, ref.client);
  const reused = new Map<string, string>();
  // Also a play whose state.json is gone: its setup.json still says what it uses.
  const lost = listPlaysWithProblems(f, ref.client).problems.map((x) => x.ref).filter((x) => !existsSync(join(playDir(f, x), "state.json")));
  for (const other of [...playDirs(f, ref.client), ...lost]) {
    if (other.id === ref.id || !existsSync(join(playDir(f, other), "setup.json"))) continue;
    const setup = loadSetup(f, other);
    if (!setup) throw new FactoryError(`Cannot verify setup.json for ${refString(other)}, so gw can't tell which audiences and fields it uses: restore plays/${refString(other)}/setup.json from git or undo the edit, then run this again.`);
    for (const id of Object.values(setup.fields)) reused.set(`field:${id}`, refString(other));
    for (const id of [...Object.values(setup.audiences), ...setup.existingAudiences]) reused.set(`audience:${id}`, refString(other));
  }
  const owned = [...resourcesNow(f, client), ...also].filter((r) => r.play === refString(ref)).map((r) => {
    const other = madeElsewhere(f, client, r);
    if (other) throw new FactoryError(`${r.kind} ${r.id} was created in a different workspace or Clay mode (${other.where}). To look where it was made: ${other.fix}. Then run this again.`);
    const user = reused.get(`${r.kind}:${r.id}`);
    const keep = r.kind === "field" && isSharedLedgerField(r.name) ? "shared ledger field" : user ? `used by another play (${user})`
      // A recipe's audience stays while a play or a signal still uses it (ORCHID-421): archiving it would strand them.
      : r.kind === "audience" ? recipeAudienceKeep(f, ref.client, r.id, ref) : null;
    return { resource: r, keep };
  });
  const unknown = owned.some(({ resource: r, keep }) => !keep && !r.retiredAt && (r.kind === "audience" || r.kind === "field")) ? withoutSetup(f, ref) : null;
  if (unknown) {
    const { name, runs, way, restore = "setup.json" } = unknown;
    throw new FactoryError(`${name} ${runs}, so gw can't tell which of ${refString(ref)}'s audiences and fields it uses: restore plays/${name}/${restore} from git, then run this again. Without a copy, ${way}`);
  }
  return owned;
}

/**
 * Another workflow play of the client that uses things in Clay, and whose record of what is gone: one that still runs there,
 * whatever its status, or one in flight whose Gate A was approved. One a person stopped uses nothing until it goes on.
 * Whether one that was published still runs is asked of Clay: published.json stays when somebody unpublishes it.
 */
function withoutSetup(f: Factory, ref: PlayRef): { name: string; runs: string; way: string; restore?: string } | null {
  const { plays, problems } = listPlaysWithProblems(f, ref.client);
  const has = (play: PlayRef, file: string) => existsSync(join(playDir(f, play), file));
  // Its state.json says whether it is retired or goes on, and it can't be read: that comes first, and then Clay is asked.
  const damaged = problems.find((x) => x.ref.id !== ref.id && has(x.ref, "published.json") && !has(x.ref, "setup.json"))?.ref;
  if (damaged) {
    const name = refString(damaged);
    return { name, runs: "was published, has no setup.json, and its state.json can't be read", restore: "state.json", way: `look in Clay which audiences and fields ${name} uses before you archive or hide any there yourself.` };
  }
  const reads = strictReads(f, ref);
  for (const play of plays) {
    if (play.id === ref.id || play.deliverable !== "workflow" || play.status === "retired" || has(play, "setup.json")) continue;
    const name = refString(play);
    const published = livePlay(f, play);
    const running = published && stillRuns(f, ref, play, targetOf(published)?.workflowId, reads);
    if (running) return { name, runs: running.runs, way: `look in Clay which audiences and fields ${name} uses before you archive or hide any there yourself.${running.settle ? ` ${running.settle}` : ""}` };
    if (play.status !== "stopped" && play.status !== "done" && gateAWasApproved(f, play)) {
      return { name, runs: "is past Gate A and has no setup.json",
        way: `a person has Gate A write it again (the steps are under "setup.json isn't valid JSON" at https://docs.greenware.sh/reference/troubleshooting) or, if ${name} isn't going on, stops it: gw stop ${name} --comment "<why>".` };
    }
  }
  return null;
}

/** One reading of the client's live workflows for all the plays one check asks about. */
const strictReads = (f: Factory, ref: PlayRef) => ({ who: "gw retire", map: sharedMap(f, ref, "gw retire") });

/**
 * Why a published play may still run in Clay, as the message says it, and what settles that. Null only when Clay shows
 * every one of its workflows deleted, or unpublished with nothing left that starts it: no live trigger in either of
 * Clay's lists, no live workflow that calls it, no schedule or routine.
 */
function stillRuns(f: Factory, ref: PlayRef, play: PlayState, recorded: string | undefined, reads: ReturnType<typeof strictReads>): { runs: string; settle?: string } | null {
  const client = loadClient(f, ref.client);
  const name = refString(play);
  const ids = new Set([...(recorded ? [recorded] : []), ...signedWorkflows(f, play), ...workflowScope(f, client, play).ids]);
  const unread = (why: string) => ({
    runs: `was published and has no setup.json, and gw couldn't read in Clay whether it still runs (${why.replace(/\s+/g, " ").trim().replace(/\.$/, "")})`,
    settle: `Once Clay shows that ${name} is unpublished and that nothing live starts it, run this again.`,
  });
  const stop = (runs: string, step: string) => ({ runs: `${runs} and has no setup.json`, settle: `If ${name} shouldn't run any more: ${step} Then run this again.` });
  if (!ids.size) return unread("no record names its workflow");
  try {
    for (const id of ids) {
      const { blocker, gone, elsewhere } = workflowLiveness(f, ref, client, id, "");
      if (elsewhere) return { runs: `was published and has no setup.json, and gw can't tell whether it still runs (${elsewhere.why})`, ...(elsewhere.fix ? { settle: `To have gw look where it was made: ${elsewhere.fix}. Then run this again.` } : {}) };
      if (blocker) return stop("is live", blocker);
      if (gone) continue;
      const s = new Reads(f, play, reads.who);
      const drafts = readTriggers(s.clay.read, id).filter((t) => t.status === "live").map((t) => `${visible(t.triggerType)} ${t.id}`);
      if (drafts.length) return stop(`may still run in Clay (its draft, ${id}, has live triggers: ${drafts.join(", ")})`, "pause or delete them in Clay.");
      const shared = reads.map();
      const caller = callersOf(s, shared.map, id)[0];
      if (caller) return stop(`may still run in Clay (the live workflow "${visible(caller.name)}", ${caller.id}, calls it)`, `take that call out of ${caller.id} and publish it again, or unpublish ${caller.id} in Clay.`);
      const now = startsNow(f, { play, ref: name, kind: "workflow", workflowId: id, publishedSnapshotId: null, publishedAt: "", url: null }, reads.map, reads.who);
      if (now.live[0]) return stop(`may still run in Clay (the ${startName(now.live[0])} is live)`, "pause that in Clay.");
      const failed = [...s.unread, ...now.unread][0];
      if (failed) return unread(failed);
      if (now.problems[0]) return stop("may still run in Clay", `${now.problems[0].replace(/\.$/, "")}.`);
    }
    return null;
  } catch (e) {
    return unread((e as Error).message);
  }
}

/** By its history or, when that is gone, its signed record: a play Gate A only ever rejected has made nothing. */
const gateAWasApproved = (f: Factory, play: PlayRef): boolean =>
  loadApproval(f, play, "A")?.decision === "approved" || readEvents(f, play).some((e) => e.type === "gate.decided" && e.data.gate === "A" && e.data.decision === "approved");

/** Whose a target is: this play's, another play's (`play` names it), or nobody's the factory knows. */
function ownership(f: Factory, ref: PlayRef, kind: TargetKind, id: string): { state: "mine" | "other" | "unowned"; play?: string } {
  const me = refString(ref);
  if (kind === "workflow") {
    const owner = workflowOwner(f, ref.client, id);
    return owner === me ? { state: "mine" } : owner ? { state: "other", play: owner } : { state: "unowned" };
  }
  const entry: FactoryResource | undefined = resourcesNow(f, loadClient(f, ref.client)).find((r) => r.kind === kind && r.id === id);
  if (entry?.play === me) return { state: "mine" };
  return entry?.play ? { state: "other", play: entry.play } : { state: "unowned" };
}

const AUDIENCE_KEY = /^(segment|audience)Ids?$/i;

/** Every audience id a signal's input names (`segmentIds`, `audienceIds`, … at any depth); null when the input can't be read. */
function inputAudienceIds(args: string[], from: number): string[] | null {
  const at = args.findIndex((a, i) => i >= from && (a === "--input" || a.startsWith("--input=")));
  if (at < 0) return [];
  const raw = (args[at]!.startsWith("--input=") ? args[at]!.slice(8) : args[at + 1] ?? "").trim();
  let body: unknown;
  try {
    body = JSON.parse(/^[{[]/.test(raw) ? raw : readFileSync(raw, "utf8"));
  } catch {
    return null;
  }
  const ids: string[] = [];
  const walk = (node: unknown, key = ""): void => {
    if (typeof node === "string" && AUDIENCE_KEY.test(key)) ids.push(node);
    else if (Array.isArray(node)) for (const x of node) walk(x, key);
    else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, k);
  };
  walk(body);
  return ids;
}

const CLIENTS_OWN = "If you checked in Clay that it's the client's and you mean to";
/** Where the way on is written. Never the ready command: the person may have said a moment ago that it isn't the play's. */
const SEE_FLAG = "see --acknowledge-unowned in gw help action.";

export function personActionDenial(f: Factory, ref: PlayRef, path: string[], args: string[], acknowledged: readonly string[] = []): string | null {
  const command = path.join(" ");
  if (!(command in PERSON_ACTIONS) || args.includes("--") || !path.every((word, i) => args[i] === word)) {
    return "not a supported person action; use gw clay for reads, or the normal gates to publish";
  }
  if (command === "signals create" && args.some((a) => a.split("=")[0] === "--activate")) {
    return "new signals must start paused; omit --activate and confirm a separate signals resume after review";
  }
  if (command === "signals create" || command === "signals update") {
    const ids = inputAudienceIds(args, path.length);
    if (!ids) return "Cannot read the signal's --input to check which audiences it watches; pass inline JSON or a readable file.";
    const mine = new Set<string>();
    const setup = loadSetup(f, ref);
    for (const id of [...Object.values(setup?.audiences ?? {}), ...(setup?.existingAudiences ?? [])]) mine.add(id);
    const registry = resourcesNow(f, loadClient(f, ref.client)).filter((r) => r.kind === "audience" && !r.pending);
    for (const r of registry) if (r.play === refString(ref)) mine.add(r.id);
    for (const id of ids) {
      if (mine.has(id)) continue;
      const owner = registry.find((r) => r.id === id)?.play;
      if (owner) return `Refusing ${command}: its --input watches audience ${id}, which belongs to ${owner}, not ${refString(ref)}.`;
      if (!acknowledged.includes(id)) {
        const said = saidAgainst(f, ref, "audience", id);
        if (said) return `Refusing ${command}: its --input watches audience ${id}, and ${said}. ${CLIENTS_OWN} watch it, ${SEE_FLAG}`;
        return `Refusing ${command}: its --input watches audience ${id}, which isn't one this play created or its approved plan reuses as existing. If you checked in Clay that it is the client's and you mean to watch it, repeat with --acknowledge-unowned ${id}.`;
      }
    }
  }
  const target = actionTarget(path, args);
  if (!target) return null;
  const field = command === "audiences fields update" || command === "audiences fields delete";
  if (field || command === "audiences archive") {
    const id = target.id;
    const kind = field ? "field" : "audience";
    const match = ownedResources(f, ref).find(({ resource: r }) => r.kind === kind && r.id === id);
    if (!match || match.keep) return `Refusing to change ${kind} ${id ?? "(missing)"}: ${match?.keep ?? "not owned by this play (put its ID immediately after the command)"}.`;
    if (field) {
      const tail = args.slice(path.length + 1);
      const type = match.resource.entityType;
      if ((type !== "people" && type !== "companies") || tail[0] !== "--entity-type" || tail[1] !== type || tail.slice(2).some((a) => a.split("=")[0] === "--entity-type")) {
        return `Use the recorded entity type immediately after the field ID: --entity-type ${type ?? "(unknown)"}.`;
      }
      if (tail.some((a) => a.split("=")[0] === "--name")) return "Renaming a managed field would invalidate setup references; use its recorded name.";
    }
    return null;
  }
  if (!target.id) return `Refusing ${command}: it needs the ${target.kind} ID immediately after the command.`;
  const own = ownership(f, ref, target.kind, target.id);
  if (own.state === "other") return `Refusing to change ${target.kind} ${target.id}: it belongs to ${own.play}, not ${refString(ref)}.`;
  if (own.state === "unowned" && !acknowledged.includes(target.id)) {
    // Never the way around it here: the person may have said so a moment ago, while this was running.
    const said = saidAgainst(f, ref, target.kind, target.id);
    if (said) return `Refusing to change ${target.kind} ${target.id}: ${said}. It stays as it is. ${CLIENTS_OWN} change it, ${SEE_FLAG}`;
    return `${target.kind} ${target.id} wasn't created by this factory for ${refString(ref)}. If you checked in Clay that it is the client's and you mean to change it, repeat with --acknowledge-unowned ${target.id}.`;
  }
  return null;
}
