import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { loadClient } from "../src/core/factory.ts";
import { addResource } from "../src/clay/resources.ts";
import { createPlay, readEvents, refString } from "../src/core/play.ts";
import { agreeing, fakeClayBin, NOTHING_LIVE, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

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
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
    '"signals create") echo \'{"id":"td_demo","runStatus":"Paused"}\';;',
    '"schedules create") echo \'{"id":"schedule_demo","status":"active"}\';;',
    '"workflows alerts") case "$3" in create) echo \'{"id":"war_demo"}\';; *) echo \'{"workspace":{"id":"ws_demo"}}\';; esac;;',
    '"signals get") echo \'{"id":"td_demo","runStatus":"Paused","signal":{"id":"sig_demo"}}\';;',
    '"schedules list") echo \'{"data":[{"id":"schedule_demo","status":"active"}]}\';;',
    NOTHING_LIVE,
  ].join("\n"));
  const ref = createPlay(t.f, "acme", "Monitor a company", { id: "watch" });
  addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: "wf_demo", name: "Watch", stage: "build", play: refString(ref), createdAt: "2026-01-01" });
  addResource(t.f, loadClient(t.f, "acme"), { kind: "audience", id: "audseg_demo", name: "[GREENWARE] Watch", stage: "gate_a", play: refString(ref), createdAt: "2026-01-01" });
  return ref;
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
  const file = join(t.f.root, "spec.json");
  writeFileSync(file, "{}");
  const schedule = join(t.f.root, "schedule.json");
  writeFileSync(schedule, '{"prompt":"Say what ran"}');
  for (const cmd of [
    ["signals", "update", "td_demo", "--name", "Watch"], ["signals", "pause", "td_demo"], ["signals", "resume", "td_demo"], ["signals", "delete", "td_demo"],
    ["schedules", "create", "--input", schedule], ["schedules", "update", "schedule_demo", "--input", '{"status":"paused"}'], ["schedules", "delete", "schedule_demo"],
    ["workflows", "alerts", "create", "wf_demo", "--input", file], ["workflows", "alerts", "update", "wf_demo", "war_demo", "--input", '{"enabled":false}'],
    ["workflows", "alerts", "subscribe", "wf_demo"], ["workflows", "alerts", "delete", "wf_demo", "war_demo"],
    ["routines", "create", "workflow", "wf_demo", "--name", "Watch a company"], ["routines", "update", "workflow:wf_demo", "--name", "Updated watch"],
    ["workflows", "ensure-audience-writeback", "wf_demo"], ["workflows", "groups", "publish-as-function", "wf_demo", "grp_demo"],
  ]) {
    expect(agreeing((agreed) => runPersonAction(t.f, ref, cmd, true, { agreed })).exitCode).toBe(0);
  }
});

test("an unverified or non-paused signal response is a failed action, not a create to retry", () => {
  const ref = setup();
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, '"signals create") echo \'{"id":"td_demo","runStatus":"Active"}\';;');
  const r = runPersonAction(t.f, ref, ["signals", "create", "--type", "News", "--input", "{}"], true);
  expect(r.exitCode).toBe(2);
  expect(r.stderr).toContain("Do not retry");
  expect(readEvents(t.f, ref).at(-1)?.data.exitCode).toBe(2);
});

test("confirmation cannot cross workspaces or run from an engine session", () => {
  const ref = setup("ws_other");
  addResource(t.f, loadClient(t.f, "acme"), { kind: "signal", id: "td_demo", name: "", stage: "human", play: refString(ref), createdAt: "2026-01-01" });
  expect(runPersonAction(t.f, ref, ["signals", "pause", "td_demo"], true).exitCode).toBe(78);
  const cli = join(import.meta.dir, "../src/cli/main.ts");
  const r = Bun.spawnSync(["bun", cli, "action", "acme/watch", "--confirm", "--", "signals", "resume", "td_demo"], {
    env: { ...process.env, GW_HOME: t.f.root, GW_STAGE: "plan", GW_PLAY: "acme/watch", GW_CLAY: "live" },
  });
  expect(r.exitCode).not.toBe(0);
  expect(r.stderr.toString()).toContain("outside a stage session");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toBe("whoami\n");
});
