import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, readEvents } from "../src/core/play.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
const previous = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (previous === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = previous;
});

function setup(workspaceId = "ws_demo") {
  t = tempFactory({ workspaceId });
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, '"signals create") echo \'{"id":"td_demo","runStatus":"Paused"}\';;');
  return createPlay(t.f, "acme", "Monitor a company", { id: "watch" });
}

test("a person separately confirms each supported action; no agent or Publish can spend that confirmation", () => {
  const ref = setup();
  const args = ["signals", "create", "--type", "JobChange", "--input", '{"entityType":"CONTACT","segmentIds":["audseg_demo"]}'];
  expect(() => runPersonAction(t.f, ref, args, false)).toThrow("--confirm");
  const opts = { factory: t.f, client: loadClient(t.f, ref.client), mode: "live" as const, play: ref };
  for (const stage of ["human", "build", "publish"] as const) expect(clayx(args, { ...opts, stage }).exitCode).toBe(77);
  for (const bad of [[...args, "--activate"], [...args, "--activate=true"], ["workflows", "delete", "wf_demo"], ["approvals", "approve", "aar_demo"], ["sequences", "launch"], ["signals", "--", "resume", "td_demo"]]) {
    expect(runPersonAction(t.f, ref, bad, true).exitCode).not.toBe(0);
  }
  expect(existsSync(join(t.f.root, "clay-calls.txt"))).toBe(false);
  const r = runPersonAction(t.f, ref, args, true);
  expect(r.exitCode).toBe(0);
  expect(r.json).toMatchObject({ runStatus: "Paused" });
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n")).toEqual(["whoami", args.join(" ")]);
  const entry = readEvents(t.f, ref).at(-1)!.data;
  expect(entry).toMatchObject({ confirmedBy: userInfo().username, args: ["signals", "create"], exitCode: 0 });
  expect(JSON.stringify(entry)).not.toContain("audseg_demo");
  for (const cmd of ["signals update", "signals pause", "signals resume", "schedules create", "schedules update", "schedules delete", "workflows alerts create", "workflows alerts update", "workflows alerts subscribe", "routines create", "routines update", "workflows ensure-audience-writeback", "workflows groups publish-as-function"]) {
    expect(runPersonAction(t.f, ref, cmd.split(" "), true).exitCode).toBe(0);
  }
});

test("confirmation cannot cross workspaces or run from an engine session", () => {
  const ref = setup("ws_other");
  expect(runPersonAction(t.f, ref, ["signals", "pause", "td_demo"], true).exitCode).toBe(78);
  const cli = join(import.meta.dir, "../src/cli/main.ts");
  const r = Bun.spawnSync(["bun", cli, "action", "acme/watch", "--confirm", "--", "signals", "resume", "td_demo"], {
    env: { ...process.env, GW_HOME: t.f.root, GW_STAGE: "plan", GW_PLAY: "acme/watch", GW_CLAY: "live" },
  });
  expect(r.exitCode).not.toBe(0);
  expect(r.stderr.toString()).toContain("outside a stage session");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toBe("whoami\n");
});
