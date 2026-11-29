import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Factory, FactoryError, loadClient } from "../core/factory.ts";
import { isSharedLedgerField } from "../core/field-budget.ts";
import { playDir, playDirs, type PlayRef, refString } from "../core/play.ts";
import { loadSetup } from "../core/setup.ts";
import { loadResources } from "./resources.ts";

const PERSON_ACTIONS = new Set([
  "signals create", "signals update", "signals pause", "signals resume", "signals delete",
  "schedules create", "schedules update", "schedules delete",
  "workflows alerts create", "workflows alerts update", "workflows alerts delete", "workflows alerts subscribe",
  "workflows ensure-audience-writeback", "workflows groups publish-as-function",
  "routines create", "routines update",
  "audiences archive", "audiences fields update", "audiences fields delete",
]);

export function ownedResources(f: Factory, ref: PlayRef) {
  const client = loadClient(f, ref.client);
  const reused = new Set<string>();
  for (const other of playDirs(f, ref.client)) {
    if (other.id === ref.id || !existsSync(join(playDir(f, other), "setup.json"))) continue;
    const setup = loadSetup(f, other);
    if (!setup) throw new FactoryError(`Cannot verify setup.json for ${refString(other)}; check which resources it uses before cleanup.`);
    for (const id of Object.values(setup.fields)) reused.add(`field:${id}`);
    for (const id of Object.values(setup.audiences)) reused.add(`audience:${id}`);
  }
  return loadResources(f, client).filter((r) => r.play === refString(ref)).map((r) => {
    if ((r.workspaceId && r.workspaceId !== client.clayWorkspaceId) || (r.mode && r.mode !== f.config.clay)) {
      throw new FactoryError(`${r.kind} ${r.id} was created in a different workspace or Clay mode; check the client's pin and mode.`);
    }
    const keep = r.kind === "field" && isSharedLedgerField(r.name) ? "shared ledger field" : reused.has(`${r.kind}:${r.id}`) ? "used by another play" : null;
    return { resource: r, keep };
  });
}

export function personActionDenial(f: Factory, ref: PlayRef, path: string[], args: string[]): string | null {
  const command = path.join(" ");
  if (!PERSON_ACTIONS.has(command) || args.includes("--") || !path.every((word, i) => args[i] === word)) {
    return "not a supported person action; use gw clay for reads, or the normal gates to publish";
  }
  if (command === "signals create" && args.some((a) => a.split("=")[0] === "--activate")) {
    return "new signals must start paused; omit --activate and confirm a separate signals resume after review";
  }
  const field = command === "audiences fields update" || command === "audiences fields delete";
  if (field || command === "audiences archive") {
    const id = args[path.length];
    const kind = field ? "field" : "audience";
    const match = ownedResources(f, ref).find(({ resource: r }) => r.kind === kind && r.id === id);
    if (!match || match.keep) return `Refusing to change ${kind} ${id ?? "(missing)"}: ${match?.keep ?? "not owned by this play (put its ID immediately after the command)"}.`;
    if (field) {
      const tail = args.slice(path.length + 1);
      const type = match.resource.entityType;
      if ((type !== "people" && type !== "companies") || tail[0] !== "--entity-type" || tail[1] !== type || tail.slice(2).some((a) => a.split("=")[0] === "--entity-type")) {
        return `Use the recorded entity type immediately after the field ID: --entity-type ${type ?? "(unknown)"}.`;
      }
      if (tail.some((a) => a.split("=")[0] === "--name")) return "Renaming a managed field would invalidate setup references; use its recorded name.";
    }
  }
  return null;
}
