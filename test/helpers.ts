import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClient, type Factory, initFactory } from "../src/core/factory.ts";

export interface TempFactory {
  f: Factory;
  cleanup: () => void;
}

/** A throwaway factory with one client pinned to the twin workspace (ws_demo). */
export function tempFactory(opts: { workspaceId?: string | null; gold?: boolean } = {}): TempFactory {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  const f = initFactory(root, { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: opts.workspaceId === undefined ? "ws_demo" : opts.workspaceId });
  if (opts.gold) writeFileSync(join(root, "clients", "acme", "gold", "closed_won.csv"), "domain,close_date\nnorthbeam.io,2026-11-01\nledgerly.com,2026-11-02\npathwise.ai,2026-11-03\n");
  return { f, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A fake `clay` binary for live-mode tests (point GW_CLAY_BIN at it). `cases` is the body of a bash
 * `case "$1 $2" in … esac` (e.g. `"audiences list") echo '{…}';;`); anything unmatched answers
 * `{"workspace":{"id":"<workspaceId>"}}`. Every call is appended to <root>/clay-calls.txt.
 */
export function fakeClayBin(root: string, cases: string, workspaceId = "ws_demo"): string {
  const { chmodSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  const bin = join(root, "fake-clay");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
echo "$*" >> "${root}/clay-calls.txt"
case "$1 $2" in
${cases}
  *) echo '{"workspace":{"id":"${workspaceId}"}}';;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}
