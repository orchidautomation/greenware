import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "../core/factory.ts";
import { badFileError, FactoryError, nowIso, writeJson } from "../core/fsutil.ts";
import { verifyRecord } from "../core/integrity.ts";
import { acquireLease, clearingHint, holderName, newRunId } from "../core/lease.ts";
import { playDir, type PlayRef, refString } from "../core/play.ts";
import { readSnapshot } from "../core/snapshot.ts";
import type { ClientConfig } from "../core/schemas.ts";

/**
 * The resource registry (`clients/<id>/resources.json`): everything Greenware created in a client's Clay
 * workspace, recorded by clayx at the moment Clay confirmed it. It is engine-owned: stage agents can read
 * a snapshot of it but never write it, and it is how the factory knows which audiences it may update.
 */

export type ResourceKind = "audience" | "field" | "workflow" | "node-group" | "signal" | "schedule" | "alert" | "routine" | "function";

export interface FactoryResource {
  kind: ResourceKind;
  id: string;
  name: string;
  workflowId?: string;
  /** Audiences and fields: people | companies. */
  entityType?: string;
  /** Fields: text | number | date | … */
  dataType?: string;
  createdAt: string;
  /** The stage that created it, "human" for `gw clay` at the terminal, or "gate_a" for an approved setup. */
  stage: string;
  play: string | null;
  workspaceId?: string;
  mode?: "live" | "twin";
  /**
   * Set while a create timed out or answered with something unreadable: Clay may hold a resource of this
   * kind and name that nobody has an id for. The next create of the same name, or `gw retire`, reads Clay
   * back by exact name and adopts it (replacing this entry) or drops the entry.
   */
  pending?: true;
  /** While pending: the create. `since`: when it was sent, kept afterwards for a person who corrects what it made. */
  call?: string;
  since?: string;
  /** The call that made it, when gw never saw the answer and a person recorded that it happened (said.ts). */
  fromCall?: string;
  /** When gw took it for what `fromCall` made. */
  takenAt?: string;
  /** Set once the resource was archived, hidden, paused or deleted (or Clay no longer has it): retire skips it. */
  retiredAt?: string;
}

export function resourcesPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "resources.json");
}

/** Every resource the factory created for this client. Migrates the S8 `audiences.json` on first read. */
export function loadResources(f: Factory, client: ClientConfig): FactoryResource[] {
  const p = resourcesPath(f, client.id);
  if (existsSync(p)) {
    try {
      return (JSON.parse(readFileSync(p, "utf8")) as { resources?: FactoryResource[] }).resources ?? [];
    } catch (e) {
      // Not "or move it aside": without it gw no longer knows what it made in this workspace, so it would change and clean up nothing of it.
      throw badFileError(p, e, "Restore it from git");
    }
  }
  const legacy = join(clientDir(f, client.id), "audiences.json");
  if (!existsSync(legacy)) return [];
  const old = (JSON.parse(readFileSync(legacy, "utf8")) as { audiences?: Array<Omit<FactoryResource, "kind">> }).audiences ?? [];
  const migrated = old.map((a) => ({ ...a, kind: "audience" as const }));
  writeJson(p, { resources: migrated });
  rmSync(legacy);
  return migrated;
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const LOCK_WAIT_MS = 15_000;
const held = new Set<string>();

/** Run `fn` holding the client's registry lock: plays of one client write resources.json at the same time. */
function withRegistryLock<T>(f: Factory, clientId: string, fn: () => T): T {
  const key = `${f.root}:${clientId}`;
  if (held.has(key)) return fn();
  const ref = { client: clientId, id: "resources.registry" };
  const deadline = Date.now() + LOCK_WAIT_MS;
  let lease = acquireLease(f, ref, newRunId());
  while ("busy" in lease) {
    if (Date.now() > deadline) throw new FactoryError(`The resource registry of client ${clientId} is locked by ${holderName(lease.busy)}. ${clearingHint(lease.busy) ?? "Try again in a moment"}.`);
    Atomics.wait(sleeper, 0, 0, 20);
    lease = acquireLease(f, ref, newRunId());
  }
  held.add(key);
  try {
    return fn();
  } finally {
    held.delete(key);
    lease.release();
  }
}

/** Read, change and write the registry as one step under the client's lock. */
export function updateResources(f: Factory, client: ClientConfig, change: (all: FactoryResource[]) => FactoryResource[]): void {
  withRegistryLock(f, client.id, () => writeJson(resourcesPath(f, client.id), { resources: change(loadResources(f, client)) }));
}

const sameResource = (a: FactoryResource, b: Pick<FactoryResource, "kind" | "id">) => a.kind === b.kind && a.id === b.id;
const isPendingFor = (x: FactoryResource, kind: ResourceKind, name: string, play: string | null) => x.pending && x.kind === kind && x.name === name && x.play === play;

/** Record a confirmed resource. A pending entry of the same kind, name and play is replaced by it. */
export function addResource(f: Factory, client: ClientConfig, r: FactoryResource): void {
  updateResources(f, client, (all) => [...all.filter((x) => !sameResource(x, r) && !(!r.pending && isPendingFor(x, r.kind, r.name, r.play))), r]);
}

/** Record that a create may have succeeded in Clay without anyone learning its id (timeout, unreadable answer). */
export function addPendingResource(f: Factory, client: ClientConfig, r: Omit<FactoryResource, "id" | "pending">): void {
  addResource(f, client, { ...r, id: `pending:${r.kind}:${r.name || r.createdAt}`, pending: true });
}

export function pendingResource(f: Factory, client: ClientConfig, kind: ResourceKind, name: string, play: string | null): FactoryResource | undefined {
  return loadResources(f, client).find((x) => isPendingFor(x, kind, name, play));
}

/** Drop a pending entry: read-back showed Clay never created it. */
export function dropPendingResource(f: Factory, client: ClientConfig, pending: FactoryResource): void {
  updateResources(f, client, (all) => all.filter((x) => !sameResource(x, pending)));
}

/** Something taken for what a create made, as an open question again: a person named another one (answers.ts). */
export function reopened(taken: FactoryResource, call: string): FactoryResource {
  const { fromCall: _fromCall, takenAt: _takenAt, ...rest } = taken;
  return { ...rest, id: `pending:${taken.kind}:${taken.name || taken.createdAt}`, pending: true, call };
}

/** Forget what a call was taken to have made: a person said that it was another one, or none. Nothing in Clay changes. */
export function forgetMadeBy(f: Factory, client: ClientConfig, callId: string, keep?: string): void {
  if (loadResources(f, client).some((x) => x.fromCall === callId && x.id !== keep)) updateResources(f, client, (all) => all.filter((x) => x.fromCall !== callId || x.id === keep));
}

/** Mark a resource retired (archived, hidden, paused, deleted, or already gone) so a retire rerun skips it. */
export function markResourceRetired(f: Factory, client: ClientConfig, kind: ResourceKind, id: string): void {
  updateResources(f, client, (all) => all.map((x) => (x.kind === kind && x.id === id && !x.retiredAt ? { ...x, retiredAt: nowIso() } : x)));
}

export function workflowScope(f: Factory, client: ClientConfig, play?: PlayRef) {
  const ids = new Set<string>();
  if (!play || client.id !== play.client) return { ids, draft: undefined, snapshot: undefined };
  const ref = refString(play);
  for (const r of loadResources(f, client)) {
    if (r.kind === "workflow" && r.play === ref) ids.add(r.id);
  }
  const registered = new Set(ids);
  const verified = (file: string): string | undefined => {
    const path = join(playDir(f, play), file);
    if (!existsSync(path)) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return undefined;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const body = raw as Record<string, unknown>;
    const id = body.workflowId;
    if (typeof id !== "string" || !verifyRecord(f.root, body)) return undefined;
    return body.play === ref || (body.play === undefined && registered.has(id)) ? id : undefined;
  };
  // The play's own, of the version its Build recorded (snapshot.ts); one that names no play counts only for a workflow it made.
  const own = readSnapshot(f, play).snap;
  const snapshot = own && (own.play === ref || registered.has(own.workflowId)) ? own.workflowId : undefined;
  const build = verified("build.json");
  if (snapshot) ids.add(snapshot);
  if (build) ids.add(build);
  return { ids, snapshot, draft: snapshot ?? build ?? (ids.size === 1 ? [...ids][0] : undefined) };
}
