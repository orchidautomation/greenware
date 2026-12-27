import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { listPlays, loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * Publishing a play never replaces anything: a play that is to change another builds a new workflow while the old one stays
 * live, and Greenware cannot unpublish (the Clay CLI has no such command). Gate B therefore lists the
 * client's other published workflows that look like the same job, and a person acknowledges each one.
 */
export type LiveReason = "name" | "trigger" | "named";
export interface LiveSibling {
  id: string;
  name: string;
  /** Why it looks like this play's workflow: the same name, the same trigger source, or this play's idea names the play that published it. */
  reasons: LiveReason[];
}

/**
 * The published plays of the same client that this play's idea names, with the workflow each published. Whatever the
 * idea says of one ("change acme/p-01", "add Slack to acme/p-01", "like acme/p-01, for Canada"), it stays live next to
 * this one, and only a person knows whether it should. An id with a number in it counts without the client too.
 */
export function namedPlays(f: Factory, ref: PlayRef): { ref: string; workflowId: string }[] {
  const { idea } = loadPlay(f, ref);
  return listPlays(f, ref.client).flatMap((play) => {
    if (play.id === ref.id) return [];
    const whole = (name: string) => `(?<![\\w./-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`;
    const names = [`${ref.client}/${play.id}`, ...(/\d/.test(play.id) ? [play.id] : [])];
    if (!new RegExp(names.map(whole).join("|"), "i").test(idea)) return [];
    try {
      const { workflowId } = JSON.parse(readFileSync(join(playDir(f, play), "published.json"), "utf8")) as { workflowId?: unknown };
      return typeof workflowId === "string" ? [{ ref: refString(play), workflowId }] : [];
    } catch {
      return []; // not published
    }
  });
}

/**
 * What a gate says of a published play that this one's idea names: approving replaces nothing. Gate A goes by the
 * play's own record. Gate B goes by what Clay said when the play got there, and says nothing of one that is unpublished.
 */
export function namedLines(f: Factory, ref: PlayRef, gate: "A" | "B"): string[] {
  const live = gate === "B" ? recordedLiveSiblings(f, ref) : null;
  const checked = gate === "B" && siblingsChecked(f, ref);
  return namedPlays(f, ref).filter((x) => !checked || live!.some((s) => s.id === x.workflowId)).map((x) => `${x.ref} ${checked ? "is still live" : "was published"} (workflow ${x.workflowId}), and this play doesn't change or replace it: it builds a second workflow. ${x.ref} keeps running until you unpublish it in Clay. If this one is to replace it, do that before this one goes live, or both run`);
}

interface Listed {
  id: string;
  name?: string;
  publishedSnapshotId?: string | null;
}

/** The same job under a new play: ignore case, spacing and a trailing version tag ("… v2", "… (v3)"). */
function nameKey(name: string | undefined): string {
  return (name ?? "").toLowerCase().replace(/\s+/g, " ").replace(/\s*[-–(]?\s*v\d+\)?\s*$/, "").trim();
}

/**
 * What a trigger reads from: a saved segment, a signal or a Find leads query. Webhook, CSV, manual and
 * plain schedule triggers have no shared source, so two of them are not "the same trigger".
 */
function triggerSources(triggers: unknown[]): string[] {
  const keys: string[] = [];
  for (const t of triggers as Array<Record<string, unknown> | null>) {
    // `triggers list` nests these under `settings`; `triggers get` is flat. Accept both.
    const settings = (t?.settings ?? {}) as Record<string, unknown>;
    const query = ((settings.dataSource ?? t?.dataSource) as { dslQuery?: unknown } | undefined)?.dslQuery;
    const segment = settings.segmentId ?? t?.segmentId;
    const signal = settings.signalId ?? t?.signalId;
    if (typeof segment === "string") keys.push(`segment:${segment}`);
    if (typeof signal === "string") keys.push(`signal:${signal}`);
    if (typeof query === "string") keys.push(`search:${query.replace(/\s+/g, " ").trim().toLowerCase()}`);
  }
  return keys;
}

/**
 * The client's published workflows, other than `workflowId`, that share its name or its trigger source.
 * Reads only. A read that fails throws: an unchecked Gate B must not read as "nothing else is live".
 */
export function liveSiblings(f: Factory, ref: PlayRef, workflowId: string): LiveSibling[] {
  const o = { factory: f, client: loadClient(f, ref.client), stage: "human" as const, play: ref, mode: f.config.clay };
  const read = (args: string[]) => {
    const r = clayx(args, o);
    if (r.exitCode !== 0) {
      throw new FactoryError(`Cannot check the client's other published workflows: \`clay ${args.slice(0, 3).join(" ")}\` failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 200)}. Nothing was approved; fix it and try again.`);
    }
    return r.json;
  };

  const listed: Listed[] = [];
  let cursor: string | undefined;
  do {
    const page = read(["workflows", "list", ...(cursor ? ["--cursor", cursor] : [])]) as { data?: Listed[]; cursor?: string } | undefined;
    listed.push(...(page?.data ?? []));
    cursor = page?.data?.length ? page.cursor : undefined;
  } while (cursor);

  const others = listed.filter((w) => w.id !== workflowId && w.publishedSnapshotId);
  if (!others.length) return [];

  const triggersOf = (id: string) => (read(["workflows", "triggers", "list", "--workflow-id", id]) as { data?: unknown[] } | undefined)?.data ?? [];
  const mine = (read(["workflows", "get", workflowId]) as { name?: string } | undefined)?.name;
  const named = new Set(namedPlays(f, ref).map((x) => x.workflowId));
  const mySources = new Set(triggerSources(triggersOf(workflowId)));
  return others.flatMap((w) => {
    const reasons: LiveSibling["reasons"] = [];
    if (nameKey(w.name) && nameKey(w.name) === nameKey(mine)) reasons.push("name");
    if (mySources.size && triggerSources(triggersOf(w.id)).some((k) => mySources.has(k))) reasons.push("trigger");
    if (named.has(w.id)) reasons.push("named");
    return reasons.length ? [{ id: w.id, name: w.name ?? w.id, reasons }] : [];
  });
}

/** liveSiblings for the workflow Gate B is about to publish (the engine-signed snapshot's). */
export function liveSiblingsAtGateB(f: Factory, ref: PlayRef): LiveSibling[] {
  const snap = snapshotOf(f, ref);
  if (!snap) throw new FactoryError("snapshot.json is missing or was not written by the engine. Reject to Verify before approving.");
  return liveSiblings(f, ref, snap.workflowId);
}

export function describeSibling(s: LiveSibling): string {
  return `${s.id} "${s.name}" (${whyListed(s.reasons)})`;
}
/** Why a workflow is listed, in words. */
export function whyListed(reasons: readonly LiveReason[]): string {
  const same = reasons.filter((r) => r !== "named");
  return [...(same.length ? [`same ${same.join(" and ")}`] : []), ...(reasons.includes("named") ? ["this play's idea names it"] : [])].join("; ");
}

const LIVE_FILE = "live-workflows.json";

/**
 * Gate B's check, run when the play reaches the gate: the result goes to live-workflows.json (what `gw show`
 * and the next-step hint read, so they never call Clay) and a line for the gate's status message. Approving
 * checks again, so this file is only ever a display.
 */
export function gateBLiveNote(f: Factory, ref: PlayRef): string {
  const file = join(playDir(f, ref), LIVE_FILE);
  try {
    const siblings = liveSiblingsAtGateB(f, ref);
    writeJson(file, { checkedAt: nowIso(), siblings });
    if (!siblings.length) return "";
    return ` · still live next to this one: ${siblings.map(describeSibling).join("; ")}. Unpublish in Clay, or approve with ${siblings.map((s) => `--ack-live ${s.id}`).join(" ")}`;
  } catch (e) {
    writeJson(file, { checkedAt: nowIso(), error: (e as Error).message });
    return ` · ${(e as Error).message}`;
  }
}

/** Whether gateBLiveNote got an answer from Clay. */
function siblingsChecked(f: Factory, ref: PlayRef): boolean {
  try {
    return Array.isArray((JSON.parse(readFileSync(join(playDir(f, ref), LIVE_FILE), "utf8")) as { siblings?: unknown }).siblings);
  } catch {
    return false;
  }
}

/** The siblings gateBLiveNote last found (display only; empty when it found none or could not check). */
export function recordedLiveSiblings(f: Factory, ref: PlayRef): LiveSibling[] {
  const file = join(playDir(f, ref), LIVE_FILE);
  if (!existsSync(file)) return [];
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { siblings?: LiveSibling[] }).siblings ?? [];
  } catch {
    return [];
  }
}
