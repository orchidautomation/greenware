import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClient, type Factory, initFactory } from "../src/core/factory.ts";

export interface TempFactory {
  f: Factory;
  cleanup: () => void;
}

/** A throwaway factory with one client pinned to the twin workspace (ws_demo). */
export function tempFactory(opts: { workspaceId?: string | null } = {}): TempFactory {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  const f = initFactory(root, { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: opts.workspaceId === undefined ? "ws_demo" : opts.workspaceId });
  return { f, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
