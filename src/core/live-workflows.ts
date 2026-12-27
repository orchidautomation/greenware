import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ClayUnavailableError, clayx, isClayUnavailableExit } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { besideLive } from "./overlap.ts";
import { type PlayRef, playDir } from "./play.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * Publishing a play never replaces anything: a "change" play builds a new workflow while the old one stays
 * live, and Greenware cannot unpublish (the Clay CLI has no such command). Gate B therefore lists the
 * client's other published workflows that look like the same job, and a person acknowledges each one.
 */
export interface LiveSibling {
  /** The workflow, or the play (`<client>/<play>`) that built it where a damaged file hides which it is. */
  id: string;
  name: string;
  /** Why it looks like this play's workflow: the same name, the same trigger source, or built by a play that starts from the same audience, or that can't be compared because a file is damaged. */
  reasons: Array<"name" | "trigger" | "audience" | "unreadable">;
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
 * The client's published workflows, other than `workflowId`, that share its name, its trigger source or
 * the audience its play starts from, or whose play can't be compared.
 * Reads only. A read that fails throws: an unchecked Gate B must not read as "nothing else is live".
 */
export function liveSiblings(f: Factory, ref: PlayRef, workflowId: string, otherwise = "Nothing was approved; fix it and try again."): LiveSibling[] {
  const o = { factory: f, client: loadClient(f, ref.client), stage: "human" as const, play: ref, mode: f.config.clay };
  const read = (args: string[]) => {
    const r = clayx(args, o);
    if (r.exitCode !== 0) {
      const why = `\`clay ${args.slice(0, 3).join(" ")}\` failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 200)}. ${otherwise}`;
      if (isClayUnavailableExit(r.exitCode)) throw new ClayUnavailableError(`Clay is unavailable, so the client's other published workflows can't be checked: ${why}`);
      throw new FactoryError(`Cannot check the client's other published workflows: ${why}`);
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
  const mySources = new Set(triggerSources(triggersOf(workflowId)));
  const beside = besideLive(f, ref, others.map((w) => w.id));
  const found = others.flatMap((w) => {
    const reasons: LiveSibling["reasons"] = [];
    if (nameKey(w.name) && nameKey(w.name) === nameKey(mine)) reasons.push("name");
    if (mySources.size && triggerSources(triggersOf(w.id)).some((k) => mySources.has(k))) reasons.push("trigger");
    const why = beside.get(w.id);
    if (why) reasons.push(why);
    return reasons.length ? [{ id: w.id, name: w.name ?? w.id, reasons }] : [];
  });
  const hidden = [...beside].filter(([id]) => !others.some((w) => w.id === id));
  return [...found, ...hidden.map(([id, why]) => ({ id, name: "not known", reasons: [why] }))];
}

/** liveSiblings for the workflow Gate B is about to publish (the engine-signed snapshot's). */
export function liveSiblingsAtGateB(f: Factory, ref: PlayRef): LiveSibling[] {
  const snap = snapshotOf(f, ref);
  if (!snap) throw new FactoryError("snapshot.json is missing or was not written by the engine. Reject to Verify before approving.");
  return liveSiblings(f, ref, snap.workflowId);
}

export function describeSibling(s: LiveSibling): string {
  const same = s.reasons.filter((why) => why !== "unreadable");
  const why = [same.length ? `same ${same.join(" and ")}` : "", same.length < s.reasons.length ? "not compared: a file of one of the two plays is damaged" : ""].filter(Boolean).join("; ");
  return `${s.id.includes("/") ? `the workflow of ${s.id}` : `${s.id} "${s.name}"`} (${why})`;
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
