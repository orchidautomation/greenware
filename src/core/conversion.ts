import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ClayCallResult, clayx, notFound } from "../clay/clayx.ts";
import { canBeMadeBy, CLOCKS_APART_MS, confirmable, type Found, foundLine, likeliest, whyNot } from "../clay/made-by.ts";
import { addResource, loadResources } from "../clay/resources.ts";
import { type Factory, loadClient } from "./factory.ts";
import { unconfirmedMessage } from "./journal.ts";
import { nowIso } from "./fsutil.ts";
import { isConversion, type LedgerCall, readLedger, resolvable, resolveInterruptedCall } from "./ledger.ts";
import { approvalDecision, type MayLand } from "./live-version.ts";
import { appendEvent, playDir, readEvents, refString } from "./play.ts";
import { isOpen, MAY_LAND, notLiveCommand, type PublishCall, UNDECIDED } from "./publish-refusal.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { readSnapshot, signedSnapshot } from "./snapshot.ts";
import { lostLines } from "./spent-record.ts";
import { cantFinish, deletedInClay, endPlay, NOT_YET } from "./way-on.ts";

/**
 * What became of turning a function play's tested group into a published function, when Clay's answer was lost
 * (ORCHID-794). Clay has no command that says it of a request, but the source workflow shows it: a conversion takes the
 * group out, puts a call of the new function in its place, and leaves a snapshot right after the one it was made from.
 * Everything here only reads Clay. Nothing that was there before the call is ever taken for what it made, only the version
 * the conversion made counts as approved, and a read that failed is never "it isn't there".
 */

type Stage = "publish" | "human";
type ReadClay = (args: string[]) => ClayCallResult;
const reader = (f: Factory, play: PlayState, stage: Stage): ReadClay => (args) => clayx(args, { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });

/** When a call was sent, on this computer's clock. Unknown for one whose started line is gone. */
const since = (c: PublishCall): string | undefined => ("phase" in c ? c.ts : c.began);
/** For a person to read: the nearest time on record. */
const sentAt = (c: PublishCall): string => since(c) ?? c.ts;
/** When it ended, or the latest it can have been running. What Clay held for approval ran when somebody approved it. */
function until(read: ReadClay, c: PublishCall): string | undefined {
  if ("phase" in c) return c.deadline;
  const held = heldFor(c);
  if (!held) return c.ts;
  const at = (read(["approvals", "get", held]).json as { decidedAt?: unknown } | undefined)?.decidedAt;
  return typeof at === "string" ? at : undefined;
}
const heldFor = (c: PublishCall): string | undefined => ("phase" in c ? undefined : (c.heldRequest ?? undefined));

/** Whether a function can be what one of these calls made, by the one rule for whatever a call of gw's made (src/clay/made-by.ts). */
function madeByOne(read: ReadClay, calls: PublishCall[], row: Record<string, unknown>): Found {
  const all = calls.map((c) => canBeMadeBy({ kind: "function", row, since: since(c), until: until(read, c), read: (args) => read(args).json }));
  const found = all.flatMap((x) => ("found" in x ? [x.found] : []));
  return found.find((x) => !x.why) ?? found.find((x) => confirmable(x.why)) ?? found[0] ?? { id: String(row.id), name: String(row.name ?? ""), createdAt: null, why: "send time unknown" };
}
/** Whether a snapshot was there before a call: it only narrows down what is read. */
const beforeCall = (createdAt: unknown, sent: string): boolean => typeof createdAt === "string" && Date.parse(createdAt) < Date.parse(sent) - CLOCKS_APART_MS;

/** How long after a conversion Clay may still show less of the function it made than there is. */
const JUST_MADE_MS = 10 * 60_000;
function justMade(read: ReadClay, calls: PublishCall[]): boolean {
  return calls.some((c) => Date.now() - Date.parse(until(read, c) ?? "") < JUST_MADE_MS);
}
/** The same of the play's tested group: "not found" and "not published" are then no answer about its function. */
export const justConverted = (f: Factory, play: PlayState, snap: SnapshotRecord): boolean => justMade(reader(f, play, "publish"), conversionsSent(f, play).filter((c) => ofGroup(snap)(c) && !refused(c)));

const SourceGraph = z.object({
  summary: z.object({ nodeGroups: z.array(z.object({ id: z.string() })).optional() }),
  nodes: z.array(z.looseObject({ id: z.string().optional(), nodeId: z.string().optional(), nodeType: z.string().optional(), subworkflowId: z.string().nullish(), nodeConfig: z.looseObject({ subworkflowId: z.string().nullish() }).nullish() })),
});
type Nodes = z.infer<typeof SourceGraph>["nodes"];

const idOf = (n: Nodes[number]): string | undefined => n.id ?? n.nodeId;
/** The function a step calls, or undefined when it calls none. */
const calledBy = (n: Nodes[number]): string | undefined => (n.nodeType === "subworkflow_call" ? (n.subworkflowId ?? n.nodeConfig?.subworkflowId ?? undefined) : undefined);

type Fn = { id: string; name: string };
export type Converted =
  /** The tested group, and nothing else, became this function. */
  | { fn: { id: string; name: string }; publishedSnapshotId: string }
  /** It is what the tested group became, and only a person can say that this play's conversion made it. */
  | { ask: string; fn: { id: string; name: string } }
  /** Something happened to the group, and Clay doesn't show that it is the conversion Gate B approved. `live`: the functions it became. */
  | { other: string; live?: Fn[] }
  /** Clay didn't answer, or not with enough to tell. `soon`: the function is so new that Clay may not show all of it yet. */
  | { unread: string; soon?: true }
  | { deleted: true }
  /** The group is still there and nothing calls a new function. */
  | "none";

/**
 * Looks in Clay for the function made of the tested group. `known` is the function Clay named in its answer. The graph is
 * read before the snapshots, so an edit made between the tested snapshot and the conversion can't be missed.
 */
export function lookForFunction(f: Factory, play: PlayState, snap: SnapshotRecord, known?: { id: string; name: string }, stage: Stage = "publish"): Converted {
  const read = reader(f, play, stage);
  const wf = snap.workflowId;
  const target = snap.functionTarget!;
  const graph = read(["workflows", "graph", "get", wf, "--mode", "full"]);
  if (notFound(graph)) return { deleted: true };
  const shown = SourceGraph.safeParse(graph.json);
  if (graph.exitCode !== 0 || !shown.success) return { unread: `it didn't show ${wf}'s steps (graph get exit ${graph.exitCode})` };
  const { nodes, summary } = shown.data;
  const left = (list: Nodes) => target.nodeIds.filter((id) => list.some((n) => idOf(n) === id));
  const made = [...new Set(nodes.filter((n) => known || !snap.draftNodes?.[idOf(n) ?? ""]).flatMap((n) => calledBy(n) ?? []))].filter((id) => !known || id === known.id);
  if (!made.length) {
    if (known) return { other: `no step of ${wf} calls it`, live: stillLive(read, [known.id]) };
    return summary.nodeGroups?.some((g) => g.id === target.groupId) || left(nodes).length ? "none" : { other: `the tested group is gone from ${wf}, and no step there calls a new function` };
  }
  if (made.length > 1) return { other: `${wf} calls ${made.length} new functions (${made.join(", ")}), so gw can't tell which one was made from the tested group`, live: stillLive(read, made) };
  const id = made[0]!;
  const calls = conversionsSent(f, play).filter((c) => ofGroup(snap)(c) && !refused(c));
  const got = read(["workflows", "get", id]);
  const early = (what: string) => ({ unread: `it named function ${id} ${NOT_YET} ${what}`, soon: true as const });
  // One gw saw live before is gone since: that isn't Clay being slow to show it.
  const soon = () => justMade(read, calls) && !readEvents(f, play).some((e) => String(e.data.message ?? "").includes(`(${id})`) && / (?:is|are) live /.test(String(e.data.message)));
  if (notFound(got)) return soon() ? early("show it yet") : { other: `function ${id} was deleted in Clay` };
  const live = z.object({ id: z.literal(id), name: z.string().optional(), type: z.literal("subworkflow"), publishedSnapshotId: z.string().min(1), createdAt: z.string().optional() }).safeParse(got.json);
  if (got.exitCode !== 0) return { unread: `it didn't show function ${id} (workflows get exit ${got.exitCode})` };
  if (!live.success) return soon() ? early("show it published yet") : { other: `${id} isn't a published function` };
  const it: Fn[] = [{ id, name: live.data.name ?? id }];
  if (summary.nodeGroups?.some((g) => g.id === target.groupId) || left(nodes).length) return { other: `${wf} calls function ${id}, and still holds the tested group's steps`, live: it };
  const list = read(["workflows", "snapshots", "list", wf]);
  if (notFound(list)) return { deleted: true };
  const ids = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(list.json).data?.data.map((x) => x.id);
  if (list.exitCode !== 0 || !ids) return { unread: `it didn't list ${wf}'s snapshots (exit ${list.exitCode})` };
  const at = ids.indexOf(snap.snapshotId);
  const { publishedSnapshotId } = live.data;
  const could = madeByOne(read, calls, live.data);
  if (could.why && !confirmable(could.why)) return { other: `${wf} calls function ${id}, which was there before the conversion was sent` };
  const edited = notAsMade(read, id, publishedSnapshotId);
  if (edited) return "unread" in edited ? edited : !edited.gone ? { ...edited, live: it } : soon() ? early("list its versions yet") : edited;
  const fn = { id, name: known?.name ?? live.data.name ?? id };
  // Clay's own answer named it, or a person said that the conversion happened: nobody has to be asked whose it is.
  const said = known || calls.some((c) => c.resolution?.outcome === "happened");
  const found: Converted = could.why && !said ? { ask: `${foundLine(could)}: ${whyNot(could)}`, fn } : { fn, publishedSnapshotId };
  if (at === 1) return found;
  if (at === 0) return { unread: `it doesn't list the snapshot of the conversion yet` };
  if (at < 0) return { other: `the tested snapshot ${snap.snapshotId} isn't among ${wf}'s snapshots`, live: it };
  // The source was edited too: before the conversion, which then took steps nobody approved, or after it, which changes nothing.
  const next = read(["workflows", "snapshots", "get", wf, ids[at - 1]!]);
  const after = z.object({ nodes: SourceGraph.shape.nodes }).safeParse(next.json);
  if (next.exitCode !== 0 || !after.success) return { unread: `it didn't show snapshot ${ids[at - 1]} (exit ${next.exitCode})` };
  return after.data.nodes.some((n) => calledBy(n) === id) && !left(after.data.nodes).length ? found : { other: `${wf} was edited after the tested snapshot ${snap.snapshotId} and before function ${id} was made from it, and nobody approved that edit`, live: it };
}

/** Which of these functions are published now. One Clay didn't show isn't named: nobody is told to delete what may not be there. */
function stillLive(read: ReadClay, ids: string[]): Fn[] {
  return ids.flatMap((id) => {
    const r = read(["workflows", "get", id]);
    const x = z.object({ name: z.string().optional(), publishedSnapshotId: z.string().min(1) }).safeParse(r.json).data;
    return r.exitCode === 0 && x ? [{ id, name: x.name ?? id }] : [];
  });
}

/** What a play that can't finish leaves in Clay, the function's name first. Undefined when nothing of it is live. */
export function functionsLeft(live: Fn[] | undefined): string | undefined {
  if (!live?.length) return undefined;
  const names = live.map((x) => `${JSON.stringify(x.name.replace(/\s+/g, " ").slice(0, 80))} (${x.id})`).join(" and ");
  return live.length === 1 ? `Function ${names} is live in Clay, not confirmed as what Gate B approved: delete it in Clay if it shouldn't be used` : `Functions ${names} are live in Clay, not confirmed as what Gate B approved: delete them in Clay if they shouldn't be used`;
}
/** The same when the source workflow is gone, so only the workspace's list can say what the conversion made. */
export function madeSince(f: Factory, play: PlayState, snap: SnapshotRecord, stage: Stage = "publish"): string | undefined {
  const read = reader(f, play, stage);
  const could = functionsSince(f, play, read, conversionsSent(f, play).filter((c) => ofGroup(snap)(c) && !refused(c)));
  if ("unread" in could) return `Look in Clay for a function made from ${snap.workflowId}, because Clay couldn't say whether there is one (${could.unread}): delete it in Clay if it shouldn't be used`;
  return perhapsMade(could.filter((x) => !x.why));
}
/** What a conversion gw can't confirm left in Clay: the functions it was seen to become, else whichever was made since. */
export const leftUnconfirmed = (f: Factory, play: PlayState, snap: SnapshotRecord, live: Fn[] | undefined, stage: Stage = "publish"): string | undefined => functionsLeft(live) ?? madeSince(f, play, snap, stage);
const perhapsMade = (dated: Found[]): string | undefined =>
  !dated.length ? undefined : `${named(dated).replace("function", "Function")} ${dated.length === 1 ? "is there, and gw can't tell whether it came from this play: delete it in Clay if it did and" : "are there, and gw can't tell whether they came from this play: delete them in Clay if they did and"} shouldn't be used`;

/** The function of this id, for a stop that names it, when it is live. */
export const functionLeft = (f: Factory, play: PlayState, id: string): string | undefined => functionsLeft(stillLive(reader(f, play, "publish"), [id]));

/**
 * Why the version a function runs isn't known to be the one its conversion made, or null when it is. A conversion publishes
 * the first version; whoever edits the function and publishes it makes a later one.
 */
export function notAsMade(read: ReadClay, id: string, live: string): { other: string; gone?: true } | { unread: string } | null {
  const versions = read(["workflows", "versions", "list", id]);
  if (notFound(versions)) return { other: `function ${id} was deleted in Clay`, gone: true };
  const all = z.object({ data: z.array(z.object({ id: z.string(), number: z.number().nullable() })) }).safeParse(versions.json).data?.data;
  if (versions.exitCode !== 0 || !all) return { unread: `it didn't list function ${id}'s versions (exit ${versions.exitCode})` };
  // No later look numbers them, so only the person can judge it.
  if (all.some((v) => v.number === null)) return { other: `Clay gives a version of function ${id} no number, so gw can't tell whether it runs the one the conversion made` };
  const first = all.length ? all.reduce((a, b) => (b.number! < a.number! ? b : a)) : null;
  if (!first) return { unread: `it doesn't say which version of function ${id} came first` };
  let runs = live;
  if (all.length > 1 && first.id === live) {
    // Somebody published another one, maybe since `live` was read.
    const now = read(["workflows", "get", id]);
    const shown = z.object({ id: z.literal(id), publishedSnapshotId: z.string().min(1) }).safeParse(now.json).data;
    if (now.exitCode !== 0 || !shown) return { unread: `it didn't show which version function ${id} runs (workflows get exit ${now.exitCode})` };
    runs = shown.publishedSnapshotId;
  }
  return first.id === runs ? null : { other: `function ${id} was changed and published again after it was made: it runs snapshot ${runs}, and the conversion made ${first.id}` };
}

/** Whether a call asked for the group that was tested last. A group Build made again since has another id. */
const ofGroup = (snap: SnapshotRecord) => (c: PublishCall): boolean => c.args[3] === snap.workflowId && c.args[4] === snap.functionTarget?.groupId;

/** This play's conversions, under every approval, in the order they were sent. */
function conversionsSent(f: Factory, play: PlayState): PublishCall[] {
  const { calls, interrupted, inFlight, resolved } = readLedger(f, play.client, undefined, lostLines(f, play));
  return ([...calls, ...interrupted, ...inFlight, ...resolved] as PublishCall[])
    .filter((c) => c.callId && isConversion(c) && c.play === refString(play) && c.mode === f.config.clay && c.ts >= play.createdAt)
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

/** Clay answered that it did nothing, and held no request for it. */
const refused = (c: PublishCall): boolean => !("phase" in c) && !c.resolution && c.exitCode !== 0 && !c.heldRequest && !isOpen(c);

/** How a stop asks whether a function is the one this play had made (next.ts reads it). */
export const CANT_TELL = "gw can't tell whether this play's conversion made it";
const madeItCommand = (play: PlayState, calls: PublishCall[]): string => `gw client resolve-call ${play.client} ${calls.at(-1)!.callId} happened`;

/** What a stop says of conversions nobody knows the end of, and what the person does about them. */
function openOnes(play: PlayState, open: PublishCall[], deleted = false): { what: string; todo: string } {
  const said = open.every((c) => c.resolution);
  const wf = open.at(-1)!.args[3];
  return {
    what: `The conversion into a function sent at ${when(open)} ${said ? "was recorded as happened, but Clay doesn't show it" : "never got a clear answer from Clay"}, ${MAY_LAND}${deleted ? `. ${wf} itself was deleted since` : ""}`,
    todo: `Look at ${deleted ? "the functions" : wf} in Clay. Deny a request to make one that still waits there. If no function was made from it and no request to make one waits there, record that: ${open.map((c) => notLiveCommand(play, c)).join(" and ")}`,
  };
}
/** A person changed their answer once already, so gw takes no other from them (ledger.ts). */
const settledTwice = (calls: PublishCall[]): boolean => calls.some((c) => c.resolution?.corrected === true);
const STANDS = "That answer was changed once already, so it can't be changed again";
/** What a person does about an answer Clay didn't give in full. */
export const looksAgain = (play: PlayState, soon?: true): string => `Nothing is sent again; gw retry ${refString(play)} looks again${soon ? "" : `. If that keeps failing, end the play: ${endPlay(play)}`}`;
const when = (calls: PublishCall[]): string => calls.map((c) => `${sentAt(c).slice(0, 10)} ${sentAt(c).slice(11, 16)} UTC`).join(" and ");

/** Every workflow function Clay lists that wasn't there before these calls, other plays' own left out. Why one isn't surely theirs goes with it. */
function functionsSince(f: Factory, play: PlayState, read: ReadClay, calls: PublishCall[]): Found[] | { unread: string } {
  const others = new Set(loadResources(f, loadClient(f, play.client)).filter((r) => r.kind === "function" && r.play !== refString(play)).map((r) => r.id));
  const out: Found[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = read(["functions", "list", "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]);
    const got = z.object({ data: z.array(z.looseObject({ id: z.string(), kind: z.string().optional() })), cursor: z.string().optional() }).safeParse(r.json);
    if (r.exitCode !== 0 || !got.success) return { unread: `it didn't list the workspace's functions (exit ${r.exitCode})` };
    // Workflow functions come first, newest first (functions list --help).
    const all = got.data.data.filter((x) => x.kind === "workflow_function").map((x) => madeByOne(read, calls, { ...x, id: x.id.replace(/^workflow:/, "") }));
    out.push(...all.filter((x) => x.why !== "older" && !others.has(x.id)));
    cursor = got.data.cursor;
    if (!cursor || all.length < got.data.data.length || all.some((x) => x.why === "older")) return out;
  }
  return { unread: "it lists more functions than gw reads" };
}

/**
 * What a conversion of a group Build has replaced since came to: the function the source called right after it (`gone`
 * when that was deleted), or the functions made since that could be it.
 */
function madeBy(f: Factory, play: PlayState, read: ReadClay, c: PublishCall): { fn: { id: string; name: string }; gone?: true } | { could: Found[] } | { unread: string } {
  const wf = c.args[3]!;
  const sent = sentAt(c);
  const seen = new Set<string>();
  const could: Found[] = [];
  const called = (r: ClayCallResult): ReturnType<typeof madeBy> | null => {
    const nodes = z.object({ nodes: SourceGraph.shape.nodes }).safeParse(r.json).data?.nodes;
    if (r.exitCode !== 0 || !nodes) return { unread: `it didn't show what ${wf} held after the conversion was sent (exit ${r.exitCode})` };
    for (const id of nodes.flatMap((n) => calledBy(n) ?? [])) {
      if (seen.has(id)) continue;
      seen.add(id);
      const got = read(["workflows", "get", id]);
      if (notFound(got)) return { fn: { id, name: id }, gone: true };
      const fn = z.looseObject({ id: z.literal(id), name: z.string().optional() }).safeParse(got.json);
      if (got.exitCode !== 0 || !fn.success) return { unread: `it didn't show function ${id} (workflows get exit ${got.exitCode})` };
      const found = madeByOne(read, [c], fn.data);
      if (!found.why) return { fn: { id, name: fn.data.name ?? id } };
      if (confirmable(found.why)) could.push(found);
    }
    return null;
  };
  const list = read(["workflows", "snapshots", "list", wf]);
  if (!notFound(list)) {
    const all = z.object({ data: z.array(z.object({ id: z.string(), createdAt: z.string().optional() })) }).safeParse(list.json).data?.data;
    if (list.exitCode !== 0 || !all) return { unread: `it didn't list ${wf}'s snapshots (exit ${list.exitCode})` };
    // Oldest first: the one a conversion leaves comes right after what it was made from.
    for (const x of all.filter((y) => !beforeCall(y.createdAt, sent)).reverse().slice(0, 25)) {
      const found = called(read(["workflows", "snapshots", "get", wf, x.id]));
      if (found) return found;
    }
    const found = called(read(["workflows", "graph", "get", wf, "--mode", "full"]));
    if (found) return found;
  }
  // What the source called says more than what else was made since.
  if (could.length) return { could };
  const listed = functionsSince(f, play, read, [c]);
  return "unread" in listed ? listed : { could: listed };
}

const named = (list: Found[]): string => {
  const shown = likeliest(list);
  return `${shown.slice(0, 5).map((x) => `function ${foundLine(x)}${x.why ? ` (${whyNot(x)})` : ""}`).join(" and ")}${shown.length > 5 ? ` and ${shown.length - 5} more` : ""}`;
};

/** How a stop says that an earlier conversion of this play made a function already (next.ts reads it). */
export const MADE_BEFORE = "and another conversion would make a second one";
const madeBefore = (play: PlayState, fn: { id: string; name: string }, sent: string): string =>
  `This play made function ${fn.id} ("${fn.name}") already${sent}, ${MADE_BEFORE}. Nothing is sent. To keep that function, end the play: ${endPlay(play)}. If it shouldn't be used, delete it in Clay, then gw retry ${refString(play)} converts what you approved now`;

/**
 * Why nothing more may be converted yet because of a group this play had converted, or may have, before Build made the
 * tested one: null when none of those left a function in Clay. At Publish, what gw finds goes on record.
 */
function leftByEarlier(f: Factory, play: PlayState, calls: PublishCall[], stage: Stage): { stop: string; asks?: true } | null {
  const again = `gw retry ${refString(play)}`;
  const client = loadClient(f, play.client);
  const read = reader(f, play, stage);
  const settle = stage === "publish";
  for (const c of calls.filter((x) => !refused(x) && !x.resolution?.seenLive)) {
    const held = "phase" in c || c.resolution ? undefined : (c.heldRequest ?? undefined);
    const decision = held && approvalDecision(f, play, held, stage);
    if (held && decision === "unread") return { stop: `Clay approval ${held}, for an earlier conversion of this play, couldn't be read. Nothing is sent. ${again} looks again. If that keeps failing, end the play: ${endPlay(play)}` };
    if (held && !decision) return { stop: `Clay approval ${held}, for an earlier conversion of this play, ${UNDECIDED}. Nothing is sent. Deny ${held} in Clay, then ${again}` };
    if (held && decision !== "approved") continue;
    const found = madeBy(f, play, read, c);
    if ("unread" in found) return { stop: `An earlier conversion of this play may have made a function, and Clay couldn't say: ${found.unread}. Nothing is sent. ${again} looks again. If that keeps failing, end the play: ${endPlay(play)}` };
    if ("fn" in found) {
      const failed = settle && settleConversions(f, play, [c], found.fn.id);
      if (failed) return { stop: `${failed}. Nothing is sent. ${again} tries again` };
      if (found.gone) continue;
      if (settle) addResource(f, client, { kind: "function", id: found.fn.id, name: found.fn.name, workflowId: c.args[3]!, createdAt: nowIso(), stage: "publish", play: refString(play), workspaceId: client.clayWorkspaceId ?? undefined, mode: f.config.clay });
      return { stop: madeBefore(play, found.fn, `, with the conversion sent at ${when([c])}`) };
    }
    // They looked and said what came of it. Only a function that can be this call's contradicts that it is gone.
    const dated = found.could.filter((x) => !x.why);
    if (!isOpen(c)) continue;
    if (c.resolution) {
      if (!dated.length) continue;
      return { stop: `It was recorded that the conversion sent at ${when([c])} made a function, and Clay shows ${named(dated)}. gw can't tell whether that one came from this play, ${MADE_BEFORE}. Nothing is sent. If it did, delete it in Clay, then ${again}. If it didn't, or it should stay, end the play: ${endPlay(play)}` };
    }
    const could = found.could.length ? `Clay shows ${named(found.could)}, and gw can't tell whether it came from this play` : "Clay shows no function made since";
    return {
      stop: `An earlier conversion into a function, sent at ${when([c])}, never got a clear answer from Clay, ${MAY_LAND}. ${could}. Look for it in Clay. If none was made from this play and no request to make one waits there, record that: ${notLiveCommand(play, c)}. If one was made, keep it and end the play (${endPlay(play)}), or delete it there and record that it was made: gw client resolve-call ${play.client} ${c.callId} happened. Then ${again} converts what you approved now`,
      asks: true,
    };
  }
  // Functions gw knows this play made, under whichever approval.
  for (const r of loadResources(f, client).filter((x) => x.kind === "function" && x.play === refString(play) && x.mode === f.config.clay && !x.pending)) {
    const now = read(["workflows", "get", r.id]);
    if (notFound(now)) continue;
    if (now.exitCode !== 0) return { stop: `This play made function ${r.id} before, and Clay didn't show whether it is still there (workflows get exit ${now.exitCode}). Nothing is sent. ${again} looks again. If that keeps failing, end the play: ${endPlay(play)}` };
    return { stop: madeBefore(play, { id: r.id, name: r.name }, "") };
  }
  return null;
}

/** Every request to make this play's function that nobody decided in Clay, or that couldn't be read. `denied` gets the calls whose request ended without one. */
export function heldConversions(f: Factory, play: PlayState, stage: Stage = "human", denied = new Set<PublishCall>()): MayLand[] {
  return (conversionsSent(f, play) as LedgerCall[]).flatMap((c) => {
    const id = c.heldRequest;
    if (!id || c.resolution) return [];
    const decision = approvalDecision(f, play, id, stage);
    if (decision === "unread") return [{ what: `Clay approval ${id}, for making the function, couldn't be read`, todo: "Wait until Clay answers", unread: true }];
    if (!decision) return [{ what: `Clay approval ${id} is undecided, and approving it would still make the function`, todo: `Deny ${id} in Clay` }];
    if (decision !== "approved") denied.add(c);
    return [];
  });
}

/**
 * What a function play's reopening has to wait for, as Clay shows it now: a function that was made, a request Clay holds,
 * or a conversion that may still make one. Null when nothing was sent, or nothing of it is there and nothing can land.
 * `again`: once that is settled, the same reopening works.
 */
export function leftByConversion(f: Factory, play: PlayState, stage: Stage = "human"): { what: string; todo: string; again?: true; left?: string } | null {
  const sent = conversionsSent(f, play);
  if (!sent.length) return null;
  const { snap, problem: notOurs } = readSnapshot(f, play);
  const problem = damagedSnapshot(f, play, sent) ?? (signedSnapshot(f, play) ? notOurs : undefined);
  // Which group was sent isn't known then, so neither is what to look for in Clay.
  if (problem) return { what: `Clay was asked to make a function for it, and ${problem}, so gw can't look for that function`, todo: putItBack(play), again: true };
  if (!snap?.functionTarget) return null;
  const denied = new Set<PublishCall>();
  const [held] = heldConversions(f, play, stage, denied);
  if (held) return { what: held.what, todo: held.todo, again: true };
  const read = reader(f, play, stage);
  const mine = sent.filter((c) => ofGroup(snap)(c) && !refused(c) && !denied.has(c));
  const end = `End the play instead: ${endPlay(play)}`;
  if (mine.length) {
    const found = lookForFunction(f, play, snap, undefined, stage);
    if (found !== "none" && "ask" in found) return { what: `Clay shows a function where the tested group was, and ${CANT_TELL}: ${found.ask}`, todo: settledTwice(mine) ? `${STANDS}. ${end}` : `If it did: ${madeItCommand(play, mine)}. Then gw retry ${refString(play)}. If not: ${endPlay(play)}` };
    if (found !== "none" && "fn" in found) return { what: `Clay shows function ${found.fn.id}, made from the tested group`, todo: `To have it recorded: gw retry ${refString(play)}` };
    if (found !== "none" && "other" in found) {
      const left = leftUnconfirmed(f, play, snap, found.live, stage);
      return { what: `the tested group was converted, or changed, in Clay: ${found.other}`, todo: `${left ? `${left}. ` : ""}${end}` };
    }
    if (found !== "none" && "unread" in found) return { what: `Clay couldn't say whether the function was made: ${found.unread}`, todo: "Wait until Clay answers", again: true };
    const gone = found !== "none";
    const open = mine.filter(isOpen);
    if (open.length) return settledTwice(open) ? { what: openOnes(play, open, gone).what, todo: `${STANDS}. ${end}` } : { ...openOnes(play, open, gone), again: true };
    // The source can't show it any more, so the workspace's own list has to.
    if (gone) {
      const could = functionsSince(f, play, read, mine);
      if ("unread" in could) return { what: `Clay couldn't say whether the function was made: ${could.unread}`, todo: "Wait until Clay answers", again: true };
      const dated = could.filter((x) => !x.why);
      if (dated.length) return { what: `${snap.workflowId} was deleted, and Clay shows ${named(dated)}, so gw can't tell whether it came from this play`, todo: end, left: perhapsMade(dated) };
    }
  }
  const before = leftByEarlier(f, play, sent.filter((c) => !ofGroup(snap)(c) && !denied.has(c)), stage);
  return before && { what: before.stop.split(". Nothing is sent")[0]!, todo: before.stop.includes(MADE_BEFORE) ? `Delete it in Clay if it shouldn't be used. Otherwise: ${endPlay(play)}` : before.stop, again: true };
}

/**
 * Why the play has no snapshot.json to look for the function with, while Clay may have made one. Undefined when each
 * conversion was refused, or when a reopening took the file away itself because the workflow is gone (gates.ts).
 */
function damagedSnapshot(f: Factory, play: PlayState, sent: PublishCall[]): string | undefined {
  if (signedSnapshot(f, play) || sent.every(refused)) return undefined;
  const there = existsSync(join(playDir(f, play), "snapshot.json"));
  if (!there && play.builtGone && play.builtGone === (play.builtDraft?.workflowId ?? play.builtGone)) return undefined;
  return there ? "its snapshot.json is cut short, or was changed since gw signed it" : "its snapshot.json is missing";
}

const putItBack = (play: PlayState): string => `Put the play's own snapshot.json back from a backup or git history, or end the play: ${endPlay(play)}`;

/** The way on for a play whose snapshot.json is damaged or gone while Clay may have made its function, so Build can't record it again. Null for any other. */
export function conversionLost(f: Factory, play: PlayState): string | null {
  const sent = conversionsSent(f, play);
  return sent.length && damagedSnapshot(f, play, sent) ? `Clay was asked to make a function for it, so gw doesn't build it again. ${putItBack(play)}. Once that file is back: gw retry ${refString(play)}` : null;
}

/** Whether what became of this play's last conversion is something `gw retry` finds out, or a person can record. */
export const conversionOnRecord = (f: Factory, play: PlayState): boolean => conversionsSent(f, play).length > 0;

/** What the person does about a function only they can say is this play's. */
export const askedOf = (fn: Fn): string => `Function ${JSON.stringify(fn.name.replace(/\s+/g, " ").slice(0, 80))} (${fn.id}) is live there: delete it in Clay if this play made it and it shouldn't be used`;

export type EarlierConversion =
  | { receipt: { operation: "published"; workflow: { id: string; name: string } } }
  | { requestId: string }
  /** Nothing was converted, and nothing sent can still convert it: it may be sent. */
  | { clear: true }
  | { stop: string; asks?: true };

/**
 * How Publish goes on from a conversion it has no answer to. Clay is looked at first, whatever anybody recorded. It is
 * sent again only when nothing was converted and nothing may still land: it never reached Clay, Clay refused it, or a
 * person looked and recorded that it didn't happen.
 */
export function earlierConversion(f: Factory, play: PlayState, snap: SnapshotRecord, approvedAt: string): EarlierConversion {
  const sent = conversionsSent(f, play);
  const mine = sent.filter(ofGroup(snap));
  const again = `gw retry ${refString(play)}`;
  const before = leftByEarlier(f, play, sent.filter((c) => !mine.includes(c)), "publish");
  if (before) return before;
  // A gw before v0.16 gave its calls no id, so nobody can record an answer to one: a new approval is the answer.
  const unnamed = readLedger(f, play.client).calls.some((c) => !c.callId && isConversion(c) && c.play === refString(play) && ofGroup(snap)(c) && [0, 1, 5, 81].includes(c.exitCode) && c.ts >= approvedAt);
  if (!mine.length && !unnamed) return { clear: true };
  const open = mine.filter(isOpen);
  const found = lookForFunction(f, play, snap);
  if (found === "none" || "deleted" in found) {
    if (found === "none" && unnamed) return { stop: unconfirmedMessage("The conversion", "B", "its submission has no confirmed receipt") };
    if (open.length) {
      const { what, todo } = openOnes(play, open, found !== "none");
      if (settledTwice(open)) return { stop: `${what}. ${STANDS}. ${cantFinish(play, found === "none" ? undefined : madeSince(f, play, snap))}` };
      if (found !== "none") return open.every((c) => c.resolution) ? { stop: `${what}. ${cantFinish(play, madeSince(f, play, snap))}` } : { stop: `${what}. ${todo}. Then ${again}`, asks: true };
      return { stop: `${what}. ${todo}. Then ${again} sends it once more, without new tests. If the function is there, ${again} finds it. If you can't tell, end the play: ${endPlay(play)}`, asks: true };
    }
    // Clay held it, and gw ended before it noted the request.
    const held = (mine.at(-1) as LedgerCall | undefined)?.heldRequest;
    if (held && /^aar_[A-Za-z0-9]+$/.test(held) && found === "none" && !mine.at(-1)!.resolution) return { requestId: held };
    if (found === "none") return { clear: true };
    // The reopening asks the same, so it is only printed when it works.
    const left = leftByConversion(f, play, "publish");
    return { stop: !left ? deletedInClay(play, snap.workflowId) : left.again ? `${left.what}. Nothing is sent again. ${left.todo}. Then ${again}` : `${left.what}. ${cantFinish(play, left.left)}` };
  }
  if ("ask" in found && !mine.length) return { stop: `Clay shows a function where the tested group was, and ${CANT_TELL}: ${found.ask}. ${cantFinish(play, askedOf(found.fn))}` };
  if ("ask" in found && settledTwice(mine)) return { stop: `Clay shows a function where the tested group was, and ${CANT_TELL}: ${found.ask}. ${STANDS}. ${cantFinish(play, askedOf(found.fn))}` };
  if ("ask" in found) return { stop: `Clay shows a function where the tested group was, and ${CANT_TELL}: ${found.ask}. Nothing was recorded, and nothing is sent again. Look at it in Clay. If the conversion made it, record that: ${madeItCommand(play, mine)}. Then ${again} records the function. If not, end the play: ${endPlay(play)}`, asks: true };
  if ("unread" in found) return { stop: `Clay was asked to make a function of the tested group and gave no answer, and Clay couldn't say what came of it: ${found.unread}. ${looksAgain(play, found.soon)}` };
  if ("other" in found) return { stop: `Clay was asked to make a function of the tested group and gave no answer, and gw can't confirm what came of it: ${found.other}. ${cantFinish(play, leftUnconfirmed(f, play, snap, found.live))}` };
  // Whichever was not known: an answer Clay contradicts is taken back.
  const failed = settleConversions(f, play, open.length ? open.filter((c) => !c.resolution) : mine.slice(-1), found.fn.id);
  if (failed) return { stop: `${failed}. Nothing is sent. ${again} tries again` };
  return { receipt: { operation: "published", workflow: found.fn } };
}

/**
 * gw saw the function these calls were sent to make, so nobody has to say what became of them. A person's answer that Clay
 * contradicts is taken back, and they are told. Why it couldn't be recorded, or null.
 */
function settleConversions(f: Factory, play: PlayState, calls: PublishCall[], fn: string): string | null {
  // A call another process still runs has its own answer coming.
  const running = new Set(readLedger(f, play.client).inFlight.map((c) => c.callId));
  const said = (c: PublishCall) => c.resolution?.outcome === "did-not-happen";
  for (const c of calls.filter((x) => !running.has(x.callId!) && (x.resolution ? said(x) && !x.resolution.seenLive : "phase" in x || resolvable(x)))) {
    try {
      resolveInterruptedCall(f, play.client, c.callId!, "happened", { by: "greenware", seenLive: true, note: `Greenware found function ${fn} in Clay, made from the group this call was sent to convert` });
    } catch (e) {
      return `Clay shows function ${fn}, made by the conversion sent at ${when([c])}, and gw couldn't record that: ${(e as Error).message}`;
    }
    if (!said(c)) continue;
    const message = `${c.resolution!.by} recorded that call ${c.callId} didn't happen, and Clay shows function ${fn}, which it made: it is recorded as happened now`;
    appendEvent(f, play, "note", { message, callId: c.callId }, "publish");
    console.error(`${refString(play)}: ${message}`);
  }
  return null;
}
