import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "../core/factory.ts";
import { writeJson } from "../core/fsutil.ts";
import type { ClientConfig } from "../core/schemas.ts";

/**
 * The resource registry (`clients/<id>/resources.json`): everything Greenware created in a client's Clay
 * workspace, recorded by clayx at the moment Clay confirmed it. It is engine-owned: stage agents can read
 * a snapshot of it but never write it, and it is how the factory knows which audiences it may update.
 */

export type ResourceKind = "audience" | "field" | "workflow";

export interface FactoryResource {
  kind: ResourceKind;
  id: string;
  name: string;
  /** Audiences and fields: people | companies. */
  entityType?: string;
  /** Fields: text | number | date | … */
  dataType?: string;
  createdAt: string;
  /** The stage that created it, "human" for `gw clay` at the terminal, or "gate_a" for an approved setup. */
  stage: string;
  play: string | null;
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
