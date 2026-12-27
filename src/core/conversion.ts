import { z } from "zod";
import { clayx, notFound } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { unconfirmedMessage } from "./journal.ts";
import { isConversion, type LedgerCall, readLedger, resolveInterruptedCall } from "./ledger.ts";
import { refString } from "./play.ts";
import { isOpen, MAY_LAND, notLiveCommand, type PublishCall } from "./publish-refusal.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { lostLines } from "./spent-record.ts";
import { cantFinish, deletedInClay, endPlay } from "./way-on.ts";

/**
 * What became of turning a function play's tested group into a published function, when Clay's answer was lost
 * (ORCHID-794). Clay has no command that says it of a request, but the source workflow shows it: a conversion takes the
 * group out, puts a call of the new function in its place, and leaves a snapshot right after the one it was made from.
 * Everything here only reads.
 */

const SourceGraph = z.object({
  summary: z.object({ nodeGroups: z.array(z.object({ id: z.string() })).optional() }),
  nodes: z.array(z.looseObject({ id: z.string().optional(), nodeId: z.string().optional(), nodeType: z.string().optional(), subworkflowId: z.string().nullish(), nodeConfig: z.looseObject({ subworkflowId: z.string().nullish() }).nullish() })),
});
type Nodes = z.infer<typeof SourceGraph>["nodes"];

const idOf = (n: Nodes[number]): string | undefined => n.id ?? n.nodeId;
/** The function a step calls, or undefined when it calls none. */
const calledBy = (n: Nodes[number]): string | undefined => (n.nodeType === "subworkflow_call" ? (n.subworkflowId ?? n.nodeConfig?.subworkflowId ?? undefined) : undefined);

export type Converted =
  /** The tested group, and nothing else, became this function. */
  | { fn: { id: string; name: string }; publishedSnapshotId: string }
  /** Something happened to the group, and Clay doesn't show that it is the conversion Gate B approved. */
  | { other: string }
  /** Clay didn't answer, or not with enough to tell. */
  | { unread: string }
  | { deleted: true }
  /** The group is still there and nothing calls a new function. */
  | "none";

/**
 * Looks in Clay for the function made of the tested group. `known` is the function Clay named in its answer. The graph is
 * read before the snapshots, so an edit made between the tested snapshot and the conversion can't be missed.
 */
export function lookForFunction(f: Factory, play: PlayState, snap: SnapshotRecord, known?: { id: string; name: string }): Converted {
  const client = loadClient(f, play.client);
  const read = (args: string[]) => clayx(args, { factory: f, client, stage: "publish", play, mode: f.config.clay });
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
    if (known) return { other: `no step of ${wf} calls it` };
    return summary.nodeGroups?.some((g) => g.id === target.groupId) || left(nodes).length ? "none" : { other: `the tested group is gone from ${wf}, and no step there calls a new function` };
  }
  if (made.length > 1) return { other: `${wf} calls ${made.length} new functions (${made.join(", ")}), so gw can't tell which one was made from the tested group` };
  const id = made[0]!;
  const fn = read(["workflows", "get", id]);
  if (notFound(fn)) return { other: `function ${id} was deleted in Clay` };
  const live = z.object({ id: z.literal(id), name: z.string().optional(), type: z.literal("subworkflow"), publishedSnapshotId: z.string().min(1) }).safeParse(fn.json);
  if (fn.exitCode !== 0) return { unread: `it didn't show function ${id} (workflows get exit ${fn.exitCode})` };
  if (!live.success) return { other: `${id} isn't a published function` };
  if (summary.nodeGroups?.some((g) => g.id === target.groupId) || left(nodes).length) return { other: `${wf} calls function ${id}, and still holds the tested group's steps` };
  const list = read(["workflows", "snapshots", "list", wf]);
  if (notFound(list)) return { deleted: true };
  const ids = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(list.json).data?.data.map((x) => x.id);
  if (list.exitCode !== 0 || !ids) return { unread: `it didn't list ${wf}'s snapshots (exit ${list.exitCode})` };
  const at = ids.indexOf(snap.snapshotId);
  const found = { fn: { id, name: known?.name ?? live.data.name ?? id }, publishedSnapshotId: live.data.publishedSnapshotId };
  if (at === 1) return found;
  if (at === 0) return { unread: `it doesn't list the snapshot of the conversion yet` };
  if (at < 0) return { other: `the tested snapshot ${snap.snapshotId} isn't among ${wf}'s snapshots` };
  // The source was edited too: before the conversion, which then took steps nobody approved, or after it, which changes nothing.
  const next = read(["workflows", "snapshots", "get", wf, ids[at - 1]!]);
  const after = z.object({ nodes: SourceGraph.shape.nodes }).safeParse(next.json);
  if (next.exitCode !== 0 || !after.success) return { unread: `it didn't show snapshot ${ids[at - 1]} (exit ${next.exitCode})` };
  return after.data.nodes.some((n) => calledBy(n) === id) && !left(after.data.nodes).length ? found : { other: `${wf} was edited after the tested snapshot ${snap.snapshotId} and before ${id} was made from it` };
}

/** This play's conversions, under every approval, in the order they were sent. */
function conversionsSent(f: Factory, play: PlayState): PublishCall[] {
  const { calls, interrupted, inFlight, resolved } = readLedger(f, play.client, undefined, lostLines(f, play));
  return ([...calls, ...interrupted, ...inFlight, ...resolved] as PublishCall[])
    .filter((c) => c.callId && isConversion(c) && c.play === refString(play) && c.mode === f.config.clay && c.ts >= play.createdAt)
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

/** What a stop says of conversions nobody knows the end of, and what the person does about them. */
function openOnes(play: PlayState, open: PublishCall[], deleted = false): { what: string; todo: string } {
  const at = open.map((c) => `${c.ts.slice(0, 10)} ${c.ts.slice(11, 16)} UTC`).join(" and ");
  const said = open.every((c) => c.resolution);
  const wf = open.at(-1)!.args[3];
  return {
    what: `The conversion into a function sent at ${at} ${said ? "was recorded as happened, but Clay doesn't show it" : "never got a clear answer from Clay"}, ${MAY_LAND}${deleted ? `. ${wf} itself was deleted since` : ""}`,
    todo: `Look at ${deleted ? "the functions" : wf} in Clay. If no function was made from it and no request to make one waits there, record that: ${open.map((c) => notLiveCommand(play, c)).join(" and ")}`,
  };
}

/** What a function play's reopening has to wait for: a conversion that may still make its function. Null when none can. */
export function leftByConversion(f: Factory, play: PlayState): { what: string; todo: string } | null {
  const open = conversionsSent(f, play).filter(isOpen);
  return open.length ? openOnes(play, open) : null;
}

/** Whether what became of this play's last conversion is something `gw retry` finds out, or a person can record. */
export const conversionOnRecord = (f: Factory, play: PlayState): boolean => conversionsSent(f, play).length > 0;

export type EarlierConversion =
  | { receipt: { operation: "published"; workflow: { id: string; name: string } } }
  | { requestId: string }
  /** Nothing was converted, and nothing sent can still convert it: it may be sent. */
  | { clear: true }
  | { stop: string; asks?: true };

/**
 * How Publish goes on from a conversion it has no answer to. It is sent again only when nothing was converted and nothing
 * may still land: it never reached Clay, Clay refused it, or a person looked and recorded that it didn't happen. `same`:
 * it was sent under the approval that stands, so the function it made is the one that was approved.
 */
export function earlierConversion(f: Factory, play: PlayState, snap: SnapshotRecord, same: boolean): EarlierConversion {
  const sent = conversionsSent(f, play);
  const open = sent.filter(isOpen);
  const again = `gw retry ${refString(play)}`;
  // A gw before v0.16 gave its calls no id, so nobody can record an answer to one: a new approval is the answer.
  if (same && readLedger(f, play.client).calls.some((c) => !c.callId && isConversion(c) && c.play === refString(play) && [0, 1, 5, 81].includes(c.exitCode))) {
    const found = lookForFunction(f, play, snap);
    if (found === "none") return { stop: unconfirmedMessage("The conversion", "B", "its submission has no confirmed receipt") };
  }
  const ask = (deleted = false): EarlierConversion => {
    const { what, todo } = openOnes(play, open, deleted);
    if (deleted) return open.every((c) => c.resolution) ? { stop: `${what}. ${cantFinish(play)}` } : { stop: `${what}. ${todo}. Then ${again}`, asks: true };
    return { stop: `${what}. ${todo}. Then ${again} sends it once more, without new tests${same ? `. If the function is there, ${again} finds it` : ""}`, asks: true };
  };
  if (!same) return open.length ? ask() : { clear: true };
  const found = lookForFunction(f, play, snap);
  if (found === "none" || "deleted" in found) {
    if (open.length) return ask(found !== "none");
    // Clay held it, and gw ended before it noted the request.
    const held = (sent.at(-1) as LedgerCall | undefined)?.heldRequest;
    if (held && /^aar_[A-Za-z0-9]+$/.test(held) && found === "none") return { requestId: held };
    return found === "none" ? { clear: true } : { stop: deletedInClay(play, snap.workflowId) };
  }
  if ("unread" in found) return { stop: `Clay was asked to make a function of the tested group and gave no answer, and Clay couldn't say what came of it: ${found.unread}. Nothing is sent again. ${again} looks again. If that keeps failing, end the play: ${endPlay(play)}` };
  if ("other" in found) return { stop: `Clay was asked to make a function of the tested group and gave no answer, and gw can't confirm what came of it: ${found.other}. ${cantFinish(play)}` };
  settleConversions(f, play, open, found.fn.id);
  return { receipt: { operation: "published", workflow: found.fn } };
}

/** gw saw the function these calls were sent to make, so nobody has to say what became of them. */
function settleConversions(f: Factory, play: PlayState, open: PublishCall[], fn: string): void {
  for (const c of open.filter((x) => !x.resolution)) {
    // A call another process still runs has its own answer coming.
    try {
      resolveInterruptedCall(f, play.client, c.callId!, "happened", { by: "greenware", seenLive: true, note: `Greenware found function ${fn} in Clay, made from the group this call was sent to convert` });
    } catch {}
  }
}
