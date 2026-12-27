/** Whom a play leaves out, as its plan says it and as what was published does, judged by the saved audiences Clay has now (ORCHID-746). */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { Applied } from "./audience-exclusions.ts";
import { clientDir, type Factory } from "./factory.ts";
import { hideFilter, keep, rawOf } from "./kept-filter.ts";
import { hidePeople } from "./private-data.ts";
import { listPlays, type PlayRef, playDir } from "./play.ts";
import type { AudienceMap, Prereqs, SetupRecord, WorkspaceFacts } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { planApplies, planExistingAudiences } from "./validate.ts";
import { readWorkspaceFacts } from "./workspace.ts";

type Saved = Pick<WorkspaceFacts, "audiences"> & { collectedAt?: string };

/** The client's saved audiences as Clay was last read, and where a reading gave none of a kind, as the map still has them: what couldn't be read isn't gone. */
export function savedNow(f: Factory, clientId: string, map: AudienceMap | null = null, facts = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"))): Saved {
  const kept: WorkspaceFacts["audiences"] = {};
  for (const i of map?.optOuts?.items ?? []) if (i.kind === "audience" && i.filter) (kept[i.entityType] ??= []).push({ id: i.id, name: i.name, filter: i.filter } as WorkspaceFacts["audiences"][string][number]);
  return { audiences: { ...kept, ...facts?.audiences }, collectedAt: facts?.collectedAt };
}

/** Each filter as its saved audience has it now. One whose audience somebody deleted since (`since`: when it was surely there) leaves nobody out. */
function asSaved(applied: Applied, saved: Saved, since: string): Applied {
  const gone = [...(applied.gone ?? [])];
  const filters = applied.filters.flatMap((x) => {
    const now = x.id && saved.collectedAt && saved.collectedAt > since ? saved.audiences[x.entityType] : undefined;
    if (!now) return [x];
    const a = now.find((y) => y.id === x.id);
    if (!a) gone.push({ id: x.id!, entityType: x.entityType, filter: x.filter });
    return a ? [{ ...x, filter: a.filter ?? x.filter }] : [];
  });
  return { ...applied, filters, ...(gone.length ? { gone } : {}) };
}

/** By its plan and prereqs.json as they are now, and by the audiences its setup made of them. */
export function planLeavesOut(f: Factory, play: PlayRef, saved: Saved = savedNow(f, play.client)): Applied {
  const dir = playDir(f, play);
  let prereqs: Prereqs | null = null;
  let setup: SetupRecord | null = null;
  try {
    prereqs = loadPrereqs(dir);
    setup = loadSetup(f, play);
  } catch {
    // Gate A's own checks name what is wrong with these files.
  }
  const applied = planApplies(dir, saved, prereqs);
  const there = new Set(Object.values(saved.audiences).flatMap((x) => x.map((a) => a.id)));
  const plan = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
  const gone = planExistingAudiences(plan).filter((a) => a.role === "suppression" && !there.has(a.id)).map(({ id }) => ({ id }));
  if (gone.length) applied.gone = gone;
  if (!setup) return applied;
  const made = new Map((prereqs?.audiences ?? []).flatMap((a) => (setup.audiences[a.name] ? [[a.filter as unknown, setup.audiences[a.name]!] as const] : [])));
  return asSaved({ ...applied, filters: applied.filters.map((x) => (x.id || !made.has(x.filter) ? x : { ...x, id: made.get(x.filter)! })) }, saved, setup.appliedAt);
}

const LeavesOut = z.object({
  filters: z.array(z.object({ entityType: z.string(), filter: z.unknown(), id: z.string().optional() })),
  lists: z.array(z.string()),
  source: z.string().optional(),
  leftIn: z.array(z.object({ entry: z.string(), why: z.string() })),
  gone: z.array(z.object({ id: z.string(), entityType: z.string().optional(), filter: z.unknown().optional() })).optional(),
});
const rootOf = (dir: string) => dirname(dirname(dirname(resolve(dir))));
/** Whom a published play leaves out, as published.json keeps it: each value is counted there, and listed on this machine only. */
export function leavesOutKept(f: Factory, play: PlayRef): { leavesOut: Applied; leavesOutHash?: string } {
  const hide = (x: Applied): Applied => ({
    ...x,
    filters: x.filters.map((y) => ({ ...y, filter: hideFilter(y.filter, f.root, true) })),
    leftIn: x.leftIn.map((y) => ({ ...y, why: hidePeople(y.why) })),
    ...(x.gone ? { gone: x.gone.map((y) => ({ ...y, ...(y.filter === undefined ? {} : { filter: hideFilter(y.filter, f.root, true) }) })) } : {}),
  });
  const { shown, hash } = keep(f.root, JSON.parse(JSON.stringify(planLeavesOut(f, play))) as Applied, hide);
  return { leavesOut: shown, ...(hash ? { leavesOutHash: hash } : {}) };
}
/** Whether published.json says whom it leaves out by a record that isn't on this machine. */
export function publishedHidden(dir: string): boolean {
  try {
    const { leavesOut, leavesOutHash: hash } = JSON.parse(readFileSync(join(dir, "published.json"), "utf8")) as { leavesOut?: unknown; leavesOutHash?: string };
    return hash !== undefined && rawOf(rootOf(dir), { shown: leavesOut, hash }) === undefined;
  } catch {
    return false;
  }
}
/** By what Publish turned on. Null for a play published before that was recorded. */
export function publishedApplies(dir: string, saved: Saved): Applied | null {
  try {
    const file = JSON.parse(readFileSync(join(dir, "published.json"), "utf8")) as { leavesOut?: unknown; leavesOutHash?: string; publishedAt?: unknown };
    // Null too where whom it leaves out isn't on this machine: then nobody can say here who it still reaches.
    const was = LeavesOut.parse(rawOf(rootOf(dir), { shown: file.leavesOut, hash: file.leavesOutHash }));
    return asSaved(was, saved, String(file.publishedAt ?? ""));
  } catch {
    return null;
  }
}

/** Every filter the client's plays leave people out by, planned and published. */
export function filtersInUse(f: Factory, clientId: string, saved: Saved): Applied["filters"] {
  return listPlays(f, clientId).flatMap((p) => {
    if (p.deliverable !== "workflow" || p.status === "retired") return [];
    const dir = playDir(f, p);
    return [...(existsSync(join(dir, "plan.md")) ? planLeavesOut(f, p, saved).filters : []), ...(publishedApplies(dir, saved)?.filters ?? [])];
  });
}
