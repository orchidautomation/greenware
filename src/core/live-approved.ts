import { isDeepStrictEqual } from "node:util";
import { ClayUnavailableError, clayx, notFound } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { audienceFilterDrift, CUT_DRIFT, readFailed } from "./freeze.ts";
import { type GoLiveEdit, goLiveTriggers, signedTriggerNames } from "./golive.ts";
import { changedTriggerKeys } from "./golive-publish.ts";
import { canonical } from "./integrity.ts";
import { type ListedTrigger, PUBLISHED_SETTINGS, readTriggers, set, TRIGGER_WORDS } from "./live-state.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { shownSettings } from "./trigger-record.ts";

/**
 * Whether what runs is what Gate B approved, beyond the steps a snapshot id stands for (ORCHID-794). Clay takes no
 * snapshot when only a trigger's or the workflow's settings change, so the approved snapshot can be live on another
 * schedule. Each setting is compared with the signed ones and golive.md's edits. What Clay doesn't show is never "the same".
 */

/**
 * `lost`: something among them can never be read again, so only a new version settles it. `unanswered`: a read failed, which
 * says nothing is wrong. Without it Clay or the play's records did answer, and another setting may be live.
 */
export type OffApproval = { differs: string[]; lost?: true } | { unread: string; unanswered?: true } | null;

class Unanswered extends FactoryError {}
/** Clay's "no such thing" (exit 6) is an answer: what was deleted doesn't come back with another try. */
const failedRead = (exitCode: number, why: string): FactoryError => (exitCode === 0 || exitCode === 6 ? new FactoryError(why) : new Unanswered(why));

const text = (v: unknown): string => {
  const s = v === undefined || v === null ? "(unset)" : canonical(v);
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
};

function reads(f: Factory, play: PlayState) {
  const client = loadClient(f, play.client);
  const call = (args: string[]) => clayx(args, { factory: f, client, stage: "publish", play, mode: f.config.clay });
  const json = (args: string[]): unknown => {
    const r = call(args);
    if (r.exitCode !== 0) throw failedRead(r.exitCode, `clay ${args.slice(0, 3).join(" ")} exited ${r.exitCode}`);
    return r.json;
  };
  /** Null for a trigger the draft no longer has. */
  const trigger = (id: string): Record<string, unknown> | null => {
    const r = call(["workflows", "triggers", "get", id]);
    if (notFound(r)) return null;
    if (r.exitCode !== 0 || !r.json || typeof r.json !== "object") throw failedRead(r.exitCode, `clay workflows triggers get ${id} exited ${r.exitCode}`);
    return r.json as Record<string, unknown>;
  };
  return { json, trigger };
}

/** `found`: what `look` has found so far. A read that fails after that doesn't take it back. */
function orUnread(look: () => string[], found: () => string[] = () => []): OffApproval {
  try {
    const differs = look();
    return differs.length ? { differs } : null;
  } catch (e) {
    if (e instanceof Unanswered || e instanceof ClayUnavailableError) return found().length ? { differs: found() } : { unread: e.message, unanswered: true };
    if (e instanceof FactoryError) return { unread: e.message };
    throw e;
  }
}

/** Said without anybody's address: the stop it ends up in is saved in the play's history. */
function workflowSettings(root: string, json: (args: string[]) => unknown, snap: SnapshotRecord): string[] {
  const now = json(["workflows", "get", snap.workflowId]) as Record<string, unknown> | undefined;
  if (now?.id !== snap.workflowId) throw new FactoryError(`clay workflows get didn't return ${snap.workflowId}`);
  const [before, after] = [shownSettings(snap.workflowSettings ?? {}, root), shownSettings(now, root)];
  return Object.entries(snap.workflowSettings ?? {}).filter(([k, was]) => !isDeepStrictEqual(set(now[k]), set(was))).map(([k]) => `its ${k} is ${text(after[k])}, not ${text(before[k])}`);
}

/** What in the draft's trigger and workflow settings isn't what was signed: read once more before a publish that waited is let through. */
export function draftOffApproval(f: Factory, play: PlayState, snap: SnapshotRecord, edits: GoLiveEdit[]): OffApproval {
  const { json, trigger } = reads(f, play);
  return orUnread(() => [
    ...goLiveTriggers(snap, edits, signedTriggerNames(snap)).flatMap((t) => {
      const now = trigger(t.id);
      if (!now) return [`the ${t.type} trigger ${t.id} was deleted`];
      const keys = changedTriggerKeys(f, play, snap, edits, t.id, now);
      return keys.length ? [`the ${t.type} trigger ${t.id} changed (${keys.join(", ")})`] : [];
    }),
    ...workflowSettings(f.root, json, snap),
  ]);
}

/** What in the live version isn't what Gate B approved, although its snapshot is. `seen` gets the triggers it runs with. */
export function liveOffApproval(f: Factory, play: PlayState, snap: SnapshotRecord, edits: GoLiveEdit[], liveSnapshotId: string, seen?: (live: ListedTrigger[]) => void): OffApproval {
  if (!snap.triggerSettings || !snap.workflowSettings) return { unread: "the play's records hold no trigger or workflow settings to compare with" };
  const { json, trigger } = reads(f, play);
  const lost: string[] = [];
  const out: string[] = [];
  const off = orUnread(() => {
    const live = new Map(readTriggers(json, snap.workflowId).map((t) => [t.id, t]));
    seen?.([...live.values()]);
    const approved = goLiveTriggers(snap, edits, signedTriggerNames(snap));
    const offIn = (t: (typeof approved)[number]): string[] => {
      const now = live.get(t.id);
      if (!now) return [`the ${t.type} trigger ${t.id} isn't live`];
      if (now.pinned && now.pinned !== liveSnapshotId) return [`the ${t.type} trigger ${t.id} runs another version of the workflow (${now.pinned})`];
      const draft = trigger(t.id);
      if (!draft) lost.push(...neverShown(t));
      return triggerOff(f, play, snap, edits, t, now, draft);
    };
    for (const t of approved) out.push(...offIn(t));
    const known = new Set(approved.map((t) => t.id));
    // Clay keeps a companion next to a trigger that works by hand: nobody added it.
    for (const t of live.values()) if (!known.has(t.id) && t.triggerType !== "audience_manual") out.push(`a ${t.triggerType} trigger nobody approved is live (${t.id})`);
    out.push(...workflowSettings(f.root, json, snap));
    for (const d of audienceFilterDrift(f, play, "publish")) {
      if (!d.includes(CUT_DRIFT)) throw readFailed(d) ? new Unanswered(d) : new FactoryError(d);
      out.push(d.slice(0, d.indexOf(CUT_DRIFT) + CUT_DRIFT.length));
    }
    return [...out, ...lost];
  }, () => [...out, ...lost]);
  return off && "differs" in off && lost.length ? { ...off, lost: true } : off;
}

/** What names a trigger or its place in the workflow, and doesn't say how it runs. */
const NAMES = new Set(["id", "workflowNodeId", "triggerType", "workspace"]);
/** The signed settings of a trigger deleted from the draft that Clay's live list leaves out: nothing shows them any more. */
function neverShown(t: { id: string; type: string; settings: Record<string, unknown> }): string[] {
  const shown: readonly string[] = PUBLISHED_SETTINGS;
  const rest = Object.keys(t.settings).filter((k) => !shown.includes(k) && !NAMES.has(k) && set(t.settings[k] || null) !== null);
  return rest.length ? [`the ${t.type} trigger ${t.id} was deleted from the draft, and Clay doesn't show with which ${rest.join(", ")} it still runs`] : [];
}

/** One live trigger's settings: those Clay lists as published, and for the rest the draft's when no edit of it waits. */
function triggerOff(f: Factory, play: PlayState, snap: SnapshotRecord, edits: GoLiveEdit[], t: { id: string; type: string; settings: Record<string, unknown> }, now: ListedTrigger, draft: Record<string, unknown> | null): string[] {
  const listed: readonly string[] = PUBLISHED_SETTINGS;
  const changed = draft ? changedTriggerKeys(f, play, snap, edits, t.id, draft) : [];
  const off = PUBLISHED_SETTINGS.filter((k) => {
    // The signed copy hides what is private, so an unchanged draft stands in for it.
    const was = draft && !changed.includes(k) ? draft[k] : t.settings[k];
    return !isDeepStrictEqual(set(was || null), set(now.settings[k] || null));
  });
  const [before, after] = [shownSettings(t.settings, f.root), shownSettings(now.settings, f.root)];
  const out = off.map((k) => `the ${t.type} trigger ${t.id} runs with another setting for ${TRIGGER_WORDS[k] ?? k}: ${text(after[k])}, not ${text(before[k])}`);
  const rest = changed.filter((k) => !listed.includes(k));
  // Where a source trigger finds its records applies at once, without a publish.
  const atOnce = rest.filter((k) => k === "dataSource" || !now.unpublished);
  if (atOnce.length) out.push(`the ${t.type} trigger ${t.id} runs with other settings (${atOnce.join(", ")})`);
  // The draft holds another value than the live list showed a moment ago, and that list knew of no edit: it was changed in between.
  if (!out.length && changed.length && !now.unpublished) throw new FactoryError(`trigger ${t.id} was changed while gw read it (${changed.join(", ")})`);
  if (!out.length && rest.length) throw new FactoryError(`the draft of trigger ${t.id} changed since (${rest.join(", ")}), and Clay doesn't show whether that is live`);
  return out;
}
