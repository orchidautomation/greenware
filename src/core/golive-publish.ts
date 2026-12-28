import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { clayx } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { readJson, writeJson } from "./fsutil.ts";
import { contentChanges, edgeChanges, matchesFingerprint, nodeContent } from "./graph-diff.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { type DraftView, editLabel, editLine, type GoLiveEdit, holds, MISSING, type Read, readDraft, resolve, type Resolved, show, shown, signedTriggerNames, stable, valueAt, withValueAt } from "./golive.ts";
import { clayFailure } from "./publish-refusal.ts";
import { snapshotOf } from "./snapshot.ts";
import { changedSettings } from "./trigger-record.ts";

/**
 * Publish's half of the go-live edits (src/core/golive.ts holds the format and the Gate B view): after Gate B,
 * the engine applies golive.md to the approved draft, reads each edit back, proves nothing else changed, and
 * after publishing reads every edit back from Clay again.
 */

const Journal = z.object({
  review: z.string(),
  testedSnapshotId: z.string(),
  /** The targeted nodes as the tested draft held them, so a retry can prove only the edited paths changed. */
  nodes: z.record(z.string(), z.record(z.string(), z.unknown())),
  /** The targeted triggers the same way. A journal from before it was kept has none. */
  triggers: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /**
   * Every node of the tested draft on content (graph-diff.ts `nodeContent`), read once the draft was proven to be
   * the tested snapshot, so a refusal can show what changed. A journal from before it was kept has none.
   */
  draft: z.record(z.string(), z.object({ name: z.string(), body: z.record(z.string(), z.unknown()) })).optional(),
  goLiveSnapshotId: z.string().optional(),
});
type Journal = z.infer<typeof Journal>;

export interface AppliedEdit {
  edit: string;
  target: string;
  readBack: unknown;
}

export interface GoLivePrepared {
  goLiveSnapshotId: string;
  applied: AppliedEdit[];
}

function journalPath(f: Factory, play: PlayState): string {
  return join(f.root, ".greenware", "golive", play.client, `${play.id}.json`);
}

/** The go-live journal written under this Gate B approval, or null (none, or one from an earlier approval). */
export function goLiveJournal(f: Factory, play: PlayState, review: string): Journal | null {
  const p = journalPath(f, play);
  if (!existsSync(p)) return null;
  const j = readJson(p, Journal);
  return j.review === review ? j : null;
}

export function clearGoLiveJournal(f: Factory, play: PlayState): void {
  rmSync(journalPath(f, play), { force: true });
}

function engineCall(f: Factory, play: PlayState, restoresTested?: true) {
  const client = loadClient(f, play.client);
  const read: Read = (args) => clayx(args, { factory: f, client, stage: "publish", play, mode: f.config.clay });
  const write: Read = (args) => clayx(args, { factory: f, client, stage: "publish", play, mode: f.config.clay, engineGoLive: true, ...(restoresTested ? { restoresTested } : {}) });
  return { read, write };
}

/** The draft's latest snapshot, or why Clay didn't say. */
function latestSnapshot(read: Read, workflowId: string): { id: string } | { unread: string } {
  const snaps = read(["workflows", "snapshots", "list", workflowId]);
  const id = (snaps.json as { data?: Array<{ id: string }> } | undefined)?.data?.[0]?.id;
  return snaps.exitCode === 0 && id ? { id } : { unread: `cannot read ${workflowId}'s snapshots (exit ${snaps.exitCode})` };
}

/** Why the draft isn't the one that was proven any more, or null. `workflows publish` can't name a snapshot, so this is read right before it. */
export function movedSince(read: Read, workflowId: string, snapshotId: string): string | null {
  const now = latestSnapshot(read, workflowId);
  if ("unread" in now) return now.unread;
  return now.id === snapshotId ? null : `somebody edited the draft in Clay (snapshot ${now.id} came after ${snapshotId})`;
}

/** Every edit's target holds its go-live value right now; the errors name each one that doesn't. A text: the draft couldn't be read. */
function readBack(read: Read, workflowId: string, edits: GoLiveEdit[], triggerNames: ReadonlyMap<string, string>): { applied: AppliedEdit[]; errors: string[] } | string {
  const draft = readDraft(read, workflowId);
  if (typeof draft === "string") return draft;
  const resolved = resolve(draft, edits, triggerNames);
  if (typeof resolved[0] === "string") return { applied: [], errors: resolved as string[] };
  const applied: AppliedEdit[] = [];
  const errors: string[] = [];
  for (const r of resolved as Resolved[]) {
    const got = valueAt(r.body, r.edit.path);
    if (!holds(r.body, r.edit.path, r.edit.to)) errors.push(`${editLabel(r.edit)} (${r.id}) reads back ${shown(r.body, r.edit.path)}, not ${show(r.edit.to)}`);
    applied.push({ edit: editLine(r.edit), target: r.id, readBack: got === MISSING ? null : got });
  }
  return { applied, errors };
}

/**
 * Publish's go-live step, after Gate B and before `workflows publish`: apply each golive.md edit to the draft,
 * read each back, and prove that the draft now differs from the tested snapshot by exactly those edits. A run
 * that stopped part-way resumes under the same approval (an edit already at its go-live value is not sent
 * again). Returns the snapshot to publish, or why Publish must stop. Nothing here publishes.
 */
export function applyGoLive(f: Factory, play: PlayState, snap: SnapshotRecord, review: string, edits: GoLiveEdit[], fresh: () => string | null): GoLivePrepared | string {
  const { read, write } = engineCall(f, play);
  const wf = snap.workflowId;
  const triggerNames = signedTriggerNames(snap);
  const reopen = `gw reopen ${play.client}/${play.id} --gate B`;
  let journal = goLiveJournal(f, play, review);
  if (!journal) {
    // First attempt under this approval: the draft must be exactly the tested one before anything is sent.
    const why = fresh();
    if (why) return why;
    const draft = readDraft(read, wf);
    if (typeof draft === "string") return draft;
    const resolved = resolve(draft, edits, triggerNames);
    if (typeof resolved[0] === "string") return `${(resolved as string[]).join("; ")}; nothing was changed`;
    const nodes: Journal["nodes"] = {};
    const triggers: NonNullable<Journal["triggers"]> = {};
    for (const r of resolved as Resolved[]) (r.kind === "node" ? nodes : triggers)[r.id] = r.body;
    const tested: NonNullable<Journal["draft"]> = Object.fromEntries(draft.nodes.map((n) => [n.id, { name: n.name, body: nodeContent(n.body) }]));
    journal = { review, testedSnapshotId: snap.snapshotId, nodes, triggers, draft: tested };
    mkdirSync(dirname(journalPath(f, play)), { recursive: true });
    writeJson(journalPath(f, play), journal);
  }
  const draft = readDraft(read, wf);
  if (typeof draft === "string") return draft;
  const resolved = resolve(draft, edits, triggerNames);
  if (typeof resolved[0] === "string") return (resolved as string[]).join("; ");
  // One node or trigger may take several edits under one key (tools, scheduleConfig), and Clay replaces the key
  // whole: each write is built on the edits sent before it, not on the draft as first read.
  const pending = new Map<string, Record<string, unknown>>();
  for (const r of resolved as Resolved[]) {
    const { edit } = r;
    if (holds(r.body, edit.path, edit.to)) continue;
    if (!holds(r.body, edit.path, edit.from)) {
      return `go-live: ${editLabel(edit)} (${r.id}) is ${shown(r.body, edit.path)}, neither the tested value ${show(edit.from)} nor the go-live value ${show(edit.to)}; the draft changed after Gate B. gw published nothing now: ${reopen}, then re-verify and re-approve`;
    }
    const key = `${r.kind}:${r.id}`;
    let body: Record<string, unknown>;
    try {
      body = withValueAt(pending.get(key) ?? r.body, edit.path, edit.to) as Record<string, unknown>;
    } catch (e) {
      return `go-live: ${editLabel(edit)}: ${(e as Error).message}. gw published nothing now: ${reopen}`;
    }
    pending.set(key, body);
    const top = edit.path[0]!;
    const input = JSON.stringify({ [top]: body[top] });
    const sent = r.kind === "node" ? write(["workflows", "nodes", "update", wf, r.id, "--input", input]) : write(["workflows", "triggers", "update", r.id, "--input", input]);
    if (sent.exitCode !== 0) return `go-live: Clay refused ${editLabel(edit)} (exit ${sent.exitCode}: ${clayFailure(f, play, snap, sent)}). gw published nothing now; gw retry resumes from the edits already applied`;
  }
  // Read back every edit, then prove nothing else moved: untargeted nodes by fingerprint, targeted nodes and
  // triggers with their edited paths set back to the tested value, the wiring and the workflow's settings.
  const back = readBack(read, wf, edits, triggerNames);
  if (typeof back === "string") return `go-live read-back: ${back}. gw published nothing now`;
  if (back.errors.length) return `go-live read-back failed: ${back.errors.join("; ")}. gw published nothing now; inspect the draft in Clay, then ${reopen}`;
  // The snapshot is named before the draft is proven and again after, so what is published is what was proven.
  const proving = latestSnapshot(read, wf);
  if ("unread" in proving) return `${proving.unread} after the go-live edits`;
  const after = readDraft(read, wf);
  if (typeof after === "string") return after;
  const extra = extraChanges(f.root, snap, journal, after, edits, triggerNames);
  if (extra.length) return `go-live changed more than golive.md names: ${extra.join("; ")}. gw published nothing now: ${reopen}, then re-verify and re-approve`;
  const workflow = read(["workflows", "get", wf]);
  const settings = workflow.json as Record<string, unknown> | undefined;
  for (const [key, was] of Object.entries(snap.workflowSettings ?? {})) {
    if (workflow.exitCode !== 0 || !settings) return `cannot read ${wf}'s settings after the go-live edits (workflows get exit ${workflow.exitCode})`;
    if (!isDeepStrictEqual(settings[key] ?? null, was)) return `the workflow's ${key} changed after Gate B (${show(was)} → ${show(settings[key] ?? null)}). gw published nothing now: ${reopen}`;
  }
  const moved = movedSince(read, wf, proving.id);
  if (moved) return `${moved} while gw checked the go-live edits. gw published nothing now; gw retry checks the draft again`;
  writeJson(journalPath(f, play), { ...journal, goLiveSnapshotId: proving.id });
  return { goLiveSnapshotId: proving.id, applied: back.applied };
}

/**
 * Puts the tested values back where applyGoLive changed them, after Clay refused to publish and before Build gets the
 * draft, or when a person reopens a gate from Publish (ORCHID-770): Verify tests the draft in test mode, and Build must
 * never find it switched to live. Null when nothing the edits name still holds its go-live value, else why not. A step
 * somebody deleted, or set to a third value, since then has nothing to put back: Build's checks name what it must hold.
 */
export function revertGoLive(f: Factory, play: PlayState, snap: SnapshotRecord, review: string, edits: GoLiveEdit[]): string | null {
  const journal = goLiveJournal(f, play, review);
  if (!journal) return null;
  const { read, write } = engineCall(f, play, true);
  const wf = snap.workflowId;
  const draft = readDraft(read, wf);
  if (typeof draft === "string") return draft;
  const live = (r: Target) => holds(r.body, r.edit.path, r.edit.to) && !holds(r.body, r.edit.path, r.edit.from);
  const pending = new Map<string, Record<string, unknown>>();
  for (const r of targetsNow(draft, edits, snap, journal).filter(live)) {
    const key = `${r.kind}:${r.id}`;
    const body = withValueAt(pending.get(key) ?? r.body, r.edit.path, valueAt(r.tested, r.edit.path)) as Record<string, unknown>;
    pending.set(key, body);
    const top = r.edit.path[0]!;
    const input = JSON.stringify({ [top]: body[top] ?? null });
    const sent = r.kind === "node" ? write(["workflows", "nodes", "update", wf, r.id, "--input", input]) : write(["workflows", "triggers", "update", r.id, "--input", input]);
    if (sent.exitCode !== 0) return `Clay refused ${editLabel(r.edit)} (exit ${sent.exitCode}: ${clayFailure(f, play, snap, sent)})`;
  }
  const after = readDraft(read, wf);
  if (typeof after === "string") return after;
  const wrong = targetsNow(after, edits, snap, journal).filter((r) => live(r) || (pending.has(`${r.kind}:${r.id}`) && !holds(r.body, r.edit.path, r.edit.from)));
  return wrong.length ? wrong.map((r) => `${editLabel(r.edit)} (${r.id}) reads back ${shown(r.body, r.edit.path)}, not ${show(r.edit.from)}`).join("; ") : null;
}

/**
 * Where the draft differs from the tested one in what Publish edited, one line per value to set back, when the approval
 * those edits ran under no longer covers the play's files: golive.md can't say any more which edits they were. [] when
 * Publish edited nothing of this tested draft, or everything holds its tested value; a string when Clay couldn't be read.
 */
export function untestedValues(f: Factory, play: PlayState, snap: SnapshotRecord): string[] | string {
  const p = journalPath(f, play);
  const journal = existsSync(p) ? readJson(p, Journal) : null;
  if (journal?.testedSnapshotId !== snap.snapshotId) return [];
  const draft = readDraft(engineCall(f, play).read, snap.workflowId);
  if (typeof draft === "string") return draft;
  const said = (name: string, was: unknown, now: unknown) => changedValues(was, now).map((c) => `${name}: ${c.path.join(".")} is ${show(c.now)}, set it back to ${show(c.was)}`);
  const content = (body: unknown) => Object.fromEntries(Object.entries(nodeContent(body as Record<string, unknown>)).filter(([k]) => k !== "incomingEdges" && k !== "outgoingEdges"));
  return [
    ...Object.entries(journal.nodes).flatMap(([id, was]) => {
      const name = journal.draft?.[id]?.name ?? snap.draftNodes?.[id]?.name;
      return draft.nodes.filter((n) => n.id === id || n.name === name).flatMap((n) => said(`"${n.name}" (${n.id})`, content(was), content(n.body)));
    }),
    ...draft.triggers.flatMap((t) => {
      // The snapshot leaves private settings out (ORCHID-765), so only the journal's own copy can say what to set back.
      const kept = journal.triggers?.[t.id];
      if (kept) return said(`trigger ${t.id}`, stable(kept), stable(t.settings));
      const was = snap.triggerSettings?.[t.id];
      if (!was) return [];
      const changed = changedSettings(f.root, t.id, { settings: was, hashes: snap.triggerHashes?.[t.id] }, stable(t.settings) as Record<string, unknown>);
      return changed.map((c) => `trigger ${t.id}: ${c.text}; set ${c.key} back to its tested value`);
    }),
  ];
}

/** Each value that differs, by its path. An unset value and null are one, as in golive.md's own comparisons. */
function changedValues(was: unknown, now: unknown, path: string[] = []): { path: string[]; was: unknown; now: unknown }[] {
  if (isDeepStrictEqual(was ?? null, now ?? null)) return [];
  if (!was || !now || typeof was !== "object" || typeof now !== "object" || Array.isArray(was) !== Array.isArray(now)) return [{ path, was, now }];
  const a = was as Record<string, unknown>;
  const b = now as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => changedValues(a[k], b[k], [...path, k]));
}

interface Target {
  edit: GoLiveEdit;
  kind: "node" | "trigger";
  id: string;
  body: Record<string, unknown>;
  /**
   * It, or the step it was copied from, as tested: from the journal, which has the values as Clay had them. The snapshot hides
   * private ones, and a hidden mark is never written to Clay; it held them raw before the journal kept triggers.
   */
  tested: unknown;
}

/** What each edit was applied to, as the draft holds it now: by id, so a renamed step is still found, and any other step that has its name by now. */
function targetsNow(draft: DraftView, edits: GoLiveEdit[], snap: SnapshotRecord, journal: Journal): Target[] {
  const triggers = signedTriggerNames(snap);
  const nameOf = (id: string) => journal.draft?.[id]?.name ?? snap.draftNodes?.[id]?.name;
  return edits.flatMap((edit): Target[] => {
    const t = edit.target;
    if (t.kind === "node") {
      const id = Object.keys(journal.nodes).find((x) => nameOf(x) === t.name) ?? draft.nodes.find((n) => n.name === t.name && journal.nodes[n.id])?.id;
      return id ? draft.nodes.filter((n) => n.id === id || n.name === t.name).map((n) => ({ edit, kind: "node", id: n.id, body: n.body, tested: journal.nodes[id] })) : [];
    }
    const id = t.name ? triggers.get(t.name) : undefined;
    return draft.triggers.filter((x) => (!snap.triggerSettings || snap.triggerSettings[x.id]) && (t.name ? x.id === id : x.triggerType === t.triggerType)).map((x) => ({ edit, kind: "trigger", id: x.id, body: x.settings, tested: journal.triggers?.[x.id] ?? snap.triggerSettings?.[x.id] }));
  });
}

/** The top-level settings of one trigger, as `triggers get` shows it, that aren't the tested ones with golive.md's edits applied. */
export function changedTriggerKeys(f: Factory, play: PlayState, snap: SnapshotRecord, edits: GoLiveEdit[], id: string, now: Record<string, unknown>): string[] {
  const was = snap.triggerSettings?.[id];
  if (!was) return ["all"];
  const names = signedTriggerNames(snap);
  const own = edits.filter((e) => e.target.kind === "trigger" && (e.target.name ? names.get(e.target.name) === id : e.target.triggerType === String(was.triggerType ?? "")));
  const path = journalPath(f, play);
  const kept = own.length && existsSync(path) ? readJson(path, Journal) : null;
  const tested = (kept?.testedSnapshotId === snap.snapshotId && kept.triggers?.[id]) || was;
  const current = stable(own.reduce<unknown>((b, e) => withValueAt(b, e.path, valueAt(tested, e.path)), now)) as Record<string, unknown>;
  return [...new Set([
    ...changedSettings(f.root, id, { settings: was, hashes: snap.triggerHashes?.[id] }, current).map((c) => c.key),
    ...own.filter((e) => !holds(now, e.path, e.to)).map((e) => String(e.path[0])),
  ])];
}

/**
 * What differs between the draft now and the tested snapshot, beyond golive.md's edits, each change spelled out.
 * Nodes are compared on content and edges by what they connect (graph-diff.ts), so an edge Clay re-created with
 * a new id, or a node's recent output paths, is not a change.
 */
function extraChanges(root: string, snap: SnapshotRecord, journal: Journal, now: DraftView, edits: GoLiveEdit[], triggerNames: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];
  const byNode = new Map<string, GoLiveEdit[]>();
  const byTrigger = new Map<string, GoLiveEdit[]>();
  const resolved = resolve(now, edits, triggerNames);
  if (typeof resolved[0] === "string") return resolved as string[];
  for (const r of resolved as Resolved[]) (r.kind === "node" ? byNode : byTrigger).set(r.id, [...((r.kind === "node" ? byNode : byTrigger).get(r.id) ?? []), r.edit]);
  const reset = (body: unknown, list: GoLiveEdit[], original: unknown) =>
    list.reduce((b, e) => withValueAt(b, e.path, valueAt(original, e.path) === MISSING ? MISSING : valueAt(original, e.path)), body);
  // The draft as it would be without golive.md's edits: each edited path set back to its tested value.
  const nodes = now.nodes.map((n) => {
    const list = byNode.get(n.id);
    const original = journal.nodes[n.id];
    return list && original ? { ...n, body: reset(n.body, list, original) as Record<string, unknown> } : n;
  });
  // snapshot.json is engine-signed and the journal is not: the signed fingerprints decide whether a node changed,
  // and the journal's copy of the tested draft only spells out what changed.
  const fingerprints = Object.fromEntries(Object.entries(snap.draftNodes ?? {}).filter(([id]) => id !== "(edges)"));
  const kept = journal.draft;
  const wiring = kept ? edgeChanges(Object.entries(kept).map(([id, n]) => ({ id, name: n.name, body: n.body })), nodes).map((e) => `${e} after Gate B`) : [];
  const unexplained = (n: { id: string; name: string }, what: string) =>
    `node ${n.id} (${n.name}) ${what} (compare the node in Clay with snapshot ${snap.snapshotId}: Greenware has no record of its tested content to show the change)`;
  for (const n of nodes) {
    const print = fingerprints[n.id];
    if (!print) {
      errors.push(`node ${n.id} (${n.name}) was added after Gate B`);
      continue;
    }
    const list = byNode.get(n.id);
    if (list) {
      const original = journal.nodes[n.id];
      if (!original) errors.push(`node ${n.id} (${n.name}) was not the target recorded before the edits`);
      else if (!matchesFingerprint(root, print.hash, original)) errors.push(`node ${n.id} (${n.name}): the go-live journal's record of its tested value doesn't match the tested draft, so its edit can't be checked`);
      else {
        // Wiring is listed once for the whole graph when the tested draft was kept.
        const rewired = edgeChanges([{ ...n, body: original }], [n]);
        const changed = [...contentChanges(stable(original) as Record<string, unknown>, stable(n.body) as Record<string, unknown>), ...(kept ? [] : rewired)];
        if (changed.length) errors.push(`node ${n.id} (${n.name}) changed outside ${list.map((e) => e.path.join(".")).join(", ")}: ${changed.join(", ")}`);
        else if (rewired.length && !wiring.length) errors.push(unexplained(n, `was rewired after Gate B`));
      }
      continue;
    }
    if (matchesFingerprint(root, print.hash, n.body)) continue;
    const before = kept?.[n.id];
    const changed = before ? contentChanges(before.body, n.body) : [];
    if (changed.length) errors.push(`node ${n.id} (${n.name}) changed after Gate B, and golive.md doesn't name it: ${changed.join(", ")}`);
    else if (!before || !edgeChanges([{ ...n, body: before.body }], [n]).length || !wiring.length) errors.push(unexplained(n, "changed after Gate B, and golive.md doesn't name it"));
  }
  for (const [id, n] of Object.entries(fingerprints)) if (!now.nodes.some((x) => x.id === id)) errors.push(`node ${id} (${n.name}) was removed after Gate B`);
  errors.push(...wiring);
  const testedTriggers = snap.triggerSettings ?? {};
  for (const t of now.triggers) {
    const was = testedTriggers[t.id];
    if (!was) {
      errors.push(`trigger ${t.id} was added after Gate B`);
      continue;
    }
    const list = byTrigger.get(t.id) ?? [];
    // The tested value of an edited path, as Clay had it: the journal keeps it, and before it did, the snapshot held it raw.
    const current = stable(reset(t.settings, list, journal.triggers?.[t.id] ?? was)) as Record<string, unknown>;
    const changed = changedSettings(root, t.id, { settings: was, hashes: snap.triggerHashes?.[t.id] }, current);
    if (changed.length) errors.push(`trigger ${t.id} changed after Gate B (${changed.map((c) => (c.text.startsWith("a hidden value") ? c.text : c.key)).join(", ")})${list.length ? `, beyond ${list.map((e) => e.path.join(".")).join(", ")}` : ", and golive.md doesn't name it"}`);
  }
  for (const id of Object.keys(testedTriggers)) if (!now.triggers.some((t) => t.id === id)) errors.push(`trigger ${id} was removed after Gate B`);
  return errors;
}

/** After `workflows publish`: every go-live edit, read back from Clay once more. */
export function readBackPublished(f: Factory, play: PlayState, workflowId: string, edits: GoLiveEdit[]): { applied: AppliedEdit[]; errors: string[] } | string {
  return readBack(engineCall(f, play).read, workflowId, edits, signedTriggerNames(snapshotOf(f, play)));
}
