import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { addClient, clayConfigHome, loadClient } from "../src/core/factory.ts";
import { createPlay } from "../src/core/play.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

// ORCHID-443: Clay's workspace comes from the login (CLAY_CONFIG_HOME), not from Greenware's pin. The twin
// models one workspace per login, so a cross-client read or write fails here instead of passing by construction.

let t: TempFactory;
afterEach(() => t?.cleanup());

const twinDir = () => join(t.f.root, ".greenware", "twin");

function clients() {
  // The twin names the first login ws_demo and the next ws_demo2, in the order they first call Clay.
  const acme = loadClient(t.f, "acme");
  const beta = addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
  return { acme, beta };
}

test("two clients on separate logins have separate twin workspaces; neither can see the other's workflow", () => {
  t = tempFactory();
  const { acme, beta } = clients();
  const aPlay = createPlay(t.f, "acme", "acme play", { id: "a" });
  const bPlay = createPlay(t.f, "beta", "beta play", { id: "b" });
  const a = { factory: t.f, client: acme, stage: "build" as const, play: aPlay, mode: "twin" as const };
  const b = { factory: t.f, client: beta, stage: "build" as const, play: bPlay, mode: "twin" as const };

  clayx(["workflows", "create", "--name", "Acme workflow"], a);
  const wfB = (clayx(["workflows", "create", "--name", "Beta workflow"], b).json as { id: string }).id;
  // A second workflow exists only in A's workspace, so its id cannot collide with B's first one.
  const onlyA = (clayx(["workflows", "create", "--name", "Only in Acme"], a).json as { id: string }).id;
  expect(onlyA).not.toBe(wfB);

  // Each login reports its own workspace, not a constant.
  expect((clayx(["whoami"], a).json as { workspace: { id: string } }).workspace.id).toBe("ws_demo");
  expect((clayx(["whoami"], b).json as { workspace: { id: string } }).workspace.id).toBe("ws_demo2");

  // B's login can't see A's workflow at all.
  const read = clayx(["workflows", "get", onlyA], { ...b, stage: "human" });
  expect(read.exitCode).not.toBe(0);
  expect(JSON.parse(read.stderr).error.code).toBe("not_found");
  expect((clayx(["workflows", "list"], { ...b, stage: "human" }).json as { data: Array<{ id: string }> }).data.map((w) => w.id)).toEqual([wfB]);
  // B reads its own wf_twin1, never A's.
  expect(clayx(["workflows", "get", wfB], { ...b, stage: "human" }).json).toMatchObject({ name: "Beta workflow" });

  // A write is refused by the play's own scope before Clay is touched.
  expect(clayx(["workflows", "update", onlyA, "--name", "stolen"], b).stderr).toContain("workflow_scope_denied");

  // One state file per workspace; the first workspace keeps the legacy `state.json`, the second its own file.
  expect(existsSync(join(twinDir(), "state.json"))).toBe(true);
  expect(existsSync(join(twinDir(), "state.ws_demo2.json"))).toBe(true);
  expect(existsSync(join(twinDir(), "state.ws_demo.json"))).toBe(false);
});

test("a client pointed at another client's Clay config home is refused with workspace_mismatch", () => {
  t = tempFactory();
  const acme = loadClient(t.f, "acme");
  const aPlay = createPlay(t.f, "acme", "acme play", { id: "a" });
  const a = { factory: t.f, client: acme, stage: "build" as const, play: aPlay, mode: "twin" as const };
  clayx(["workflows", "create", "--name", "Acme workflow"], a);

  // beta reuses acme's login (a copied client folder) but pins its own workspace.
  const beta = addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2", clayConfigHome: clayConfigHome(t.f, acme) });
  const r = clayx(["workflows", "list"], { factory: t.f, client: beta, stage: "human", mode: "twin" });
  expect(r.exitCode).toBe(78);
  expect(JSON.parse(r.stderr).error.code).toBe("workspace_mismatch");
});

test("a single client keeps the ws_demo workspace and the legacy state file", () => {
  t = tempFactory();
  const acme = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "one client", { id: "one" });
  const o = { factory: t.f, client: acme, stage: "build" as const, play, mode: "twin" as const };
  clayx(["workflows", "create", "--name", "Only workflow"], o);
  expect((clayx(["whoami"], o).json as { workspace: { id: string } }).workspace.id).toBe("ws_demo");
  expect(existsSync(join(twinDir(), "state.json"))).toBe(true);
  expect(existsSync(join(twinDir(), "state.ws_demo.json"))).toBe(false);
});
