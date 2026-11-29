import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "../core/factory.ts";
import { writeJson } from "../core/fsutil.ts";
import { verifyRecord } from "../core/integrity.ts";
import { playDir, type PlayRef, refString } from "../core/play.ts";
import type { ClientConfig } from "../core/schemas.ts";

/**
 * The resource registry (`clients/<id>/resources.json`): everything Greenware created in a client's Clay
 * workspace, recorded by clayx at the moment Clay confirmed it. It is engine-owned: stage agents can read
 * a snapshot of it but never write it, and it is how the factory knows which audiences it may update.
 */

export type ResourceKind = "audience" | "field" | "workflow" | "node-group" | "signal" | "schedule" | "alert";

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
}

export function resourcesPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "resources.json");
}

/** Every resource the factory created for this client. Migrates the S8 `audiences.json` on first read. */
export function loadResources(f: Factory, client: ClientConfig): FactoryResource[] {
  const p = resourcesPath(f, client.id);
  if (existsSync(p)) return (JSON.parse(readFileSync(p, "utf8")) as { resources?: FactoryResource[] }).resources ?? [];
  const legacy = join(clientDir(f, client.id), "audiences.json");
  if (!existsSync(legacy)) return [];
  const old = (JSON.parse(readFileSync(legacy, "utf8")) as { audiences?: Array<Omit<FactoryResource, "kind">> }).audiences ?? [];
  const migrated = old.map((a) => ({ ...a, kind: "audience" as const }));
  writeJson(p, { resources: migrated });
  rmSync(legacy);
  return migrated;
}

export function addResource(f: Factory, client: ClientConfig, r: FactoryResource): void {
  const all = loadResources(f, client).filter((x) => !(x.kind === r.kind && x.id === r.id));
  writeJson(resourcesPath(f, client.id), { resources: [...all, r] });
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
  const snapshot = verified("snapshot.json");
  const build = verified("build.json");
  if (snapshot) ids.add(snapshot);
  if (build) ids.add(build);
  return { ids, snapshot, draft: snapshot ?? build ?? (ids.size === 1 ? [...ids][0] : undefined) };
}
