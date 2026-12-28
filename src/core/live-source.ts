import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Factory, FactoryError } from "./factory.ts";
import { readJson } from "./fsutil.ts";
import type { InboxItem } from "./inbox.ts";
import { clean, count, workflowUrl } from "./live-starts.ts";
import { graphChanges, liveReader, type LiveReader, type ReadJson, readSnapshotGraph, readTriggers } from "./live-state.ts";
import { buildsFunction } from "./pipeline.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { hidePeople } from "./private-data.ts";
import type { PlayState } from "./schemas.ts";
import { playSnapshot } from "./snapshot.ts";

/**
 * The workflow a function was converted from (ORCHID-794). Gate B approves the function, and gw never publishes its
 * source. Whoever does in Clay starts something nobody approved: its trigger runs, whatever the function does.
 */

interface Source { id: string; tested?: string; functionId?: string }
export interface LiveSource {
  workflowId: string;
  name: string;
  /** The live version, null when only a trigger is live. */
  version: string | null;
  /** Its own triggers that are live. */
  triggers: { id: string; type: string }[];
  /** What the live version holds that the tested one, or the conversion of it, didn't. */
  edits: string[];
  /** Why the edits aren't known. */
  unread?: string;
}

const Published = z.looseObject({ functionId: z.string().optional(), sourceWorkflowId: z.string().optional(), testedSnapshotId: z.string().optional() });

/** The signed snapshot says which workflow it is; without one, published.json does. */
function sourceOf(f: Factory, play: PlayState): Source | null {
  if (!buildsFunction(play.deliverable)) return null;
  const path = join(playDir(f, play), "published.json");
  const { snap } = playSnapshot(f, play);
  let out: z.infer<typeof Published> = {};
  try {
    if (existsSync(path)) out = readJson(path, Published);
  } catch (e) {
    if (!snap) throw e;
  }
  const id = snap?.workflowId ?? out.sourceWorkflowId;
  return id ? { id, tested: snap?.snapshotId ?? out.testedSnapshotId, functionId: out.functionId } : null;
}

/** The steps of the live version that nobody approved. The conversion itself changes the source, and that isn't an edit. */
function editsIn(read: ReadJson, { id, tested, functionId }: Source, version: string): string[] {
  if (version === tested) return [];
  if (!tested) throw new FactoryError("no record says which version was tested");
  const data = (read(["workflows", "snapshots", "list", id]) as { data?: { id: string }[] } | undefined)?.data;
  if (!Array.isArray(data)) throw new FactoryError(`Clay didn't list the snapshots of ${id}`);
  // Newest first: a conversion leaves the one right after what it was made from, and it calls the function.
  const ids = data.map((x) => x.id);
  const after = ids[ids.indexOf(tested) - 1];
  const live = readSnapshotGraph(read, id, version);
  const converted = after && functionId ? (after === version ? live : readSnapshotGraph(read, id, after)) : null;
  const newer = after !== undefined && ids.includes(version) && ids.indexOf(version) <= ids.indexOf(after);
  const from = newer && converted && JSON.stringify(converted.nodes).includes(functionId!) ? converted : readSnapshotGraph(read, id, tested);
  return from === live ? [] : graphChanges(from, live);
}

/** The play's source workflow when it is live, null when it isn't, or when the play has none. Throws when Clay can't be read. */
export function liveSource(f: Factory, play: PlayState, { read, tryRead }: Pick<LiveReader, "read" | "tryRead">): LiveSource | null {
  const src = sourceOf(f, play);
  if (!src) return null;
  const wf = tryRead(["workflows", "get", src.id]) as { name?: unknown; publishedSnapshotId?: unknown } | null;
  if (!wf) return null;
  if (wf.publishedSnapshotId === undefined) throw new FactoryError(`Clay doesn't say whether workflow ${src.id} is published`);
  const version = typeof wf.publishedSnapshotId === "string" ? wf.publishedSnapshotId : null;
  // Clay keeps a companion next to a trigger that works by hand: it starts nothing by itself.
  const triggers = readTriggers(read, src.id).filter((t) => t.status === "live" && t.triggerType !== "audience_manual").map((t) => ({ id: t.id, type: t.triggerType }));
  if (!version && !triggers.length) return null;
  const live = { workflowId: src.id, name: String(wf.name ?? src.id), version, triggers };
  try {
    return clean({ ...live, edits: version ? editsIn(read, src, version) : [] });
  } catch (e) {
    return clean({ ...live, edits: [], unread: (e as Error).message });
  }
}

/** What is said of it: that it is live, what starts it, and what in it nobody approved. */
function sourceSays(s: LiveSource, saved = false): string {
  const starts = s.triggers.length === 0 ? "no trigger of its own is live" : s.triggers.length === 1 ? `its ${s.triggers[0]!.type} trigger starts it` : `${s.triggers.length} of its triggers start it`;
  const edits = s.unread ? "; whether it was edited since the test couldn't be read" : s.edits.length ? saved ? `; edited since the test (${count(s.edits.length, "change")})` : `; edited since the test: ${s.edits[0]}${s.edits.length > 1 ? ` and ${s.edits.length - 1} more change${s.edits.length > 2 ? "s" : ""}` : ""}` : "";
  return `source workflow ${saved ? "" : `"${s.name}" `}(${s.workflowId}) is live in Clay, and nobody approved that: ${starts}${edits}`;
}
const stopIt = (s: LiveSource): string => `If it shouldn't run, unpublish it in Clay${s.triggers.length ? ", or pause its triggers there" : ""}: ${workflowUrl(s.workflowId)}`;

/** What gw check raises about it: an item when it is live, and why when Clay couldn't say. */
export function checkSource(f: Factory, play: PlayState, reads: Pick<LiveReader, "read" | "tryRead">): { items: InboxItem[]; unread: string[] } {
  const ref = refString(play);
  let s: LiveSource | null;
  try {
    s = liveSource(f, play, reads);
  } catch (e) {
    return { items: [], unread: [`whether its source workflow is live couldn't be read: ${(e as Error).message}`] };
  }
  if (!s) return { items: [], unread: [] };
  const key = `drift:${ref}:source`;
  return {
    items: [{
      client: play.client, play: ref, key, kind: "drift", title: `its ${sourceSays(s)}`, facts: `${s.version}|${s.triggers.map((t) => t.id).sort().join(",")}`,
      next: `gw inbox ack ${key} --reason "<why it may stay live>"`,
      detail: `Greenware publishes the function, never the workflow it was made from. ${s.version ? `It runs snapshot ${s.version}. ` : ""}${s.triggers.length ? `Live triggers: ${s.triggers.map((t) => `${t.type} ${t.id}`).join(", ")}. ` : ""}${s.edits.length ? `Edited: ${s.edits.join("; ")}. ` : ""}${stopIt(s)}`,
    }],
    unread: s.unread ? [`what was edited in its live source workflow couldn't be read: ${s.unread}`] : [],
  };
}

/**
 * The same right after Publish, for gw show and ops.md. It never holds up a function that is live already. Git takes
 * both, and somebody typed the workflow's and the steps' names in Clay, a rep's too: `gw check` reads them, this doesn't.
 */
export function sourceNotes(f: Factory, play: PlayState): PlayState["liveNotes"] {
  try {
    const s = liveSource(f, play, liveReader(f, play.client, "Publish"));
    return s ? { lines: [`Its ${sourceSays(s, true)}. ${stopIt(s)}`] } : undefined;
  } catch (e) {
    return { lines: [], unsure: [`Whether its source workflow is live in Clay couldn't be read (${hidePeople((e as Error).message)}): gw check ${play.client} reads it again`] };
  }
}

/** Whether an item is about the source workflow: gw pause stops the function, not that. */
export const aboutSource = (item: Pick<InboxItem, "key">, ref: PlayRef): boolean => item.key === `drift:${refString(ref)}:source`;
