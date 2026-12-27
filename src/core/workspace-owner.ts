import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { clientDir, type Factory, listClients } from "./factory.ts";

/**
 * One Clay workspace belongs to one client. The other client folders in this factory whose client.yaml pins
 * `workspaceId`, read leniently (a copied folder that still names another id counts too), sorted. Empty when
 * the workspace is the client's alone.
 */
export function otherClientsPinning(f: Factory, workspaceId: string, clientId: string): string[] {
  return listClients(f).filter((folder) => {
    if (folder === clientId) return false;
    try {
      const config = parseYaml(readFileSync(join(clientDir(f, folder), "client.yaml"), "utf8")) as { clayWorkspaceId?: unknown };
      return config?.clayWorkspaceId === workspaceId;
    } catch {
      return false;
    }
  });
}

/**
 * The same words for a play's own files, which go to git and to whoever the play is shared with: another client's id is
 * in none of them. `withOtherClients` puts it back for the screen.
 */
export function withoutOtherClients(text: string): string {
  const others = /already pinned to client ([^;]+); one workspace/.exec(text)?.[1];
  const said = text.replace(/Clay answered for workspace \S+, and/g, "Clay answered for another workspace, and");
  if (!others) return said;
  return said.replaceAll(`pinned to client ${others};`, `${OTHER};`).replaceAll(`was copied from ${others.split(", ")[0]},`, "was copied from it,")
    .replaceAll(`If ${others} is the stale one, fix that client's client.yaml`, "If the other one is stale, fix its client.yaml");
}
const OTHER = "pinned to another client (gw doctor names it)";
/** What a person reads on their own screen: which client it is, as the factory stands now. */
export function withOtherClients(f: Factory, clientId: string, text: string): string {
  const workspace = /Clay workspace (\S+) is already pinned to another client/.exec(text)?.[1];
  const others = workspace && text.includes(OTHER) ? otherClientsPinning(f, workspace, clientId) : [];
  return others.length ? text.replaceAll(OTHER, `pinned to client ${others.join(", ")}`) : text;
}

/** Why a client may not use a workspace another client pins, with the fix. */
export function sharedWorkspaceMessage(clientId: string, workspaceId: string, others: string[], adding = false): string {
  const list = others.join(", ");
  if (adding) return `Clay workspace ${workspaceId} is already pinned to client ${list}; one workspace belongs to one client. Add ${clientId} without --workspace-id and run gw client login ${clientId} to sign it in to its own workspace. Nothing was added.`;
  return `Clay workspace ${workspaceId} is already pinned to client ${list}; one workspace belongs to one client, so ${clientId} can't use it. If ${clientId} was copied from ${others[0]}, delete clients/${clientId}/.clay/ and clayWorkspaceId from clients/${clientId}/client.yaml, then sign it in to its own workspace with gw client login ${clientId}. If ${list} is the stale one, fix that client's client.yaml instead.`;
}
