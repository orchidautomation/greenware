import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { classify } from "../src/clay/classes.ts";
import { addResource, loadResources, type ResourceKind } from "../src/clay/resources.ts";
import { retirePlay, runPersonAction } from "../src/core/actions.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { signRecord } from "../src/core/integrity.ts";
import { acquireLease, PlayBusyError } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, refString, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { planExistingAudienceIds } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { agreeing, fakeClayBin, NOTHING_LIVE, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const original = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (original === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = original;
});

const calls = () => (existsSync(join(t.f.root, "clay-calls.txt")) ? readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n").slice(1) : []);
const mutations = () => calls().filter((c) => !/^(whoami|workflows (list|get)|functions list|workflows triggers list|audiences fields segments)/.test(c));

/** A live factory with a fake Clay: `cases` answers commands by their first two words. */
function setup(cases = "") {
  t = tempFactory();
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `${cases}\n${NOTHING_LIVE}`);
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "scratch work", { id: "scratch-01" });
  const owner = createPlay(t.f, "acme", "another play", { id: "owner-01" });
  const own = (kind: ResourceKind, id: string, who: PlayRef | null, extra: Record<string, string> = {}) =>
    addResource(t.f, client, { kind, id, name: id, stage: "build", play: who ? refString(who) : null, createdAt: "2026-01-01", ...extra });
  return { f: t.f, client, play, owner, own };
}

test("every id-taking verb refuses a target owned by another play, and nothing reaches Clay", () => {
  const { f, play, owner, own } = setup();
  own("workflow", "wf_other", owner);
  own("signal", "td_other", owner);
  own("schedule", "sch_other", owner);
  own("audience", "aud_other", owner);
  own("field", "fld_other", owner, { entityType: "companies" });
  const verbs = [
    ["signals", "update", "td_other", "--name", "x"], ["signals", "pause", "td_other"], ["signals", "resume", "td_other"], ["signals", "delete", "td_other"],
    ["schedules", "update", "sch_other", "--input", "{}"], ["schedules", "delete", "sch_other"],
    ["workflows", "alerts", "create", "wf_other", "--input", "{}"], ["workflows", "alerts", "update", "wf_other", "war_1", "--input", "{}"],
    ["workflows", "alerts", "delete", "wf_other", "war_1"], ["workflows", "alerts", "subscribe", "wf_other"],
    ["workflows", "ensure-audience-writeback", "wf_other"], ["workflows", "groups", "publish-as-function", "wf_other", "wfg_1"],
    ["routines", "create", "workflow", "wf_other", "--name", "x"], ["routines", "update", "workflow:wf_other", "--name", "x"],
    ["audiences", "archive", "aud_other"], ["audiences", "fields", "update", "fld_other", "--entity-type", "companies", "--hidden", "true"],
  ];
  for (const args of verbs) {
    const r = runPersonAction(f, play, args, true, { acknowledgeUnowned: ["td_other", "sch_other", "wf_other"] });
    expect([args.slice(0, 3).join(" "), r.exitCode]).toEqual([args.slice(0, 3).join(" "), 77]);
    expect(r.stderr).toMatch(/belongs to acme\/owner-01|not owned by this play/);
  }
  expect(mutations()).toEqual([]);
});

test("the function-publish guard follows the target's owner, whichever play the command names", () => {
  const { f, play, owner, own } = setup();
  savePlay(f, { ...loadPlay(f, owner), deliverable: "function" });
  own("workflow", "wf_fn", owner);
  const named = agreeing((agreed) => runPersonAction(f, play, ["workflows", "groups", "publish-as-function", "wf_fn", "wfg_1"], true, { acknowledgeUnowned: ["wf_fn"], agreed }));
  expect(named.exitCode).toBe(77);
  expect(named.stderr).toContain("function_publish_denied");
  const own_ = agreeing((agreed) => runPersonAction(f, owner, ["workflows", "groups", "publish-as-function", "wf_fn", "wfg_1"], true, { agreed }));
  expect(own_.stderr).toContain("function_publish_denied");
  expect(mutations()).toEqual([]);
});

test("an id the factory doesn't own needs an explicit acknowledgement of that exact id; another play's id never does", () => {
  const { f, play, owner, own } = setup(`"signals delete") echo '{"ok":true}';;`);
  own("signal", "td_other", owner);
  own("audience", "aud_person", null);
  const args = ["signals", "delete", "td_client"];
  const refused = runPersonAction(f, play, args, true);
  expect(refused.exitCode).toBe(77);
  expect(refused.stderr).toContain("--acknowledge-unowned td_client");
  expect(runPersonAction(f, play, args, true, { acknowledgeUnowned: ["td_else"] }).exitCode).toBe(77);
  expect(mutations()).toEqual([]);
  expect(runPersonAction(f, play, args, true, { acknowledgeUnowned: ["td_client"] }).exitCode).toBe(0);
  expect(mutations()).toEqual(["signals delete td_client"]);
  expect(runPersonAction(f, play, ["signals", "delete", "td_other"], true, { acknowledgeUnowned: ["td_other"] }).exitCode).toBe(77);
  expect(runPersonAction(f, play, ["audiences", "archive", "aud_person"], true, { acknowledgeUnowned: ["aud_person"] }).stderr).toContain("not owned by this play");
  const entry = readEvents(f, play).filter((e) => e.type === "clay.call" && e.data.confirmedBy).map((e) => e.data).find((d) => d.exitCode === 0)!;
  expect(entry).toMatchObject({ targetId: "td_client", args: ["signals", "delete"] });
});

test("the CLI passes --acknowledge-unowned through and scopes the action to the play", () => {
  const { f } = setup(`"signals pause") echo '{"ok":true}';;`);
  const gw = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: f.root, GW_CLAY: "live", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1" },
  });
  const bare = gw("action", "scratch-01", "--confirm", "--", "signals", "pause", "td_client");
  expect(bare.exitCode).toBe(77);
  expect(bare.stderr.toString()).toContain("--acknowledge-unowned td_client");
  const acked = gw("action", "scratch-01", "--confirm", "--acknowledge-unowned", "td_client", "--", "signals", "pause", "td_client");
  expect(acked.exitCode).toBe(0);
});

test("what person actions create is recorded for the play; a new schedule is paused at once", () => {
  const { f, client, play } = setup([
    `"signals create") echo '{"id":"td_new","runStatus":"Paused"}';;`,
    `"schedules create") echo '{"id":"sch_new","status":"active"}';;`,
    `"workflows alerts") case "$3" in create) echo '{"id":"war_new"}';; *) echo '{}';; esac;;`,
  ].join("\n"));
  addResource(f, client, { kind: "workflow", id: "wf_mine", name: "Mine", stage: "build", play: refString(play), createdAt: "2026-01-01" });
  expect(runPersonAction(f, play, ["signals", "create", "--type", "News", "--input", "{}"], true).exitCode).toBe(0);
  expect(runPersonAction(f, play, ["workflows", "alerts", "create", "wf_mine", "--input", "{}"], true).exitCode).toBe(0);
  const schedule = runPersonAction(f, play, ["schedules", "create", "--input", '{"prompt":"p"}'], true);
  expect(schedule.exitCode).toBe(0);
  expect(mutations()).toEqual([
    "signals create --type News --input {}", "workflows alerts create wf_mine --input {}",
    'schedules create --input {"prompt":"p"}', 'schedules update sch_new --input {"status":"paused"}',
  ]);
  const mine = loadResources(f, client).filter((r) => r.play === refString(play) && r.kind !== "workflow");
  expect(mine.map((r) => [r.kind, r.id, r.workflowId])).toEqual([["signal", "td_new", undefined], ["alert", "war_new", "wf_mine"], ["schedule", "sch_new", undefined]]);
  expect(readEvents(f, play).some((e) => e.data.createdId === "sch_new")).toBe(true);
  expect(runPersonAction(f, play, ["signals", "delete", "td_new"], true).exitCode).toBe(0);
});

test("a schedule that can't be paused is reported as active and still recorded", () => {
  const { f, client, play } = setup(`"schedules create") echo '{"id":"sch_loose","status":"active"}';;\n"schedules update") echo '{"error":{"code":"boom"}}' >&2; exit 1;;`);
  const r = runPersonAction(f, play, ["schedules", "create", "--input", "{}"], true);
  expect(r.exitCode).toBe(2);
  expect(r.stderr).toContain("sch_loose");
  expect(r.stderr).toContain("still active");
  expect(loadResources(f, client).some((x) => x.kind === "schedule" && x.id === "sch_loose" && x.play === refString(play))).toBe(true);
  const noId = runPersonAction(f, play, ["schedules", "create", "--input", "{}"], true);
  expect(noId.exitCode).toBe(2);
});

test("retire previews pausing the play's signals and pausing its schedules, and keeps its alerts with their workflow", () => {
  const { f, play, own } = setup(`"workflows alerts") echo '{"data":[{"id":"war_a","name":"war_a"}]}';;`);
  setStatus(f, play, "stopped", "done");
  own("signal", "td_a", play);
  own("schedule", "sch_a", play);
  own("alert", "war_a", play, { workflowId: "wf_a" });
  const lines = retirePlay(f, play, false).join("\n");
  expect(lines).toContain("Pause signal td_a");
  expect(lines).toContain("Pause schedule sch_a");
  expect(lines).toContain("Keep alert war_a (war_a) with its workflow wf_a");
});

const published = `"workflows get") echo '{"id":"wf_mine","publishedSnapshotId":"snap_live"}';;`;

test("archive and field changes get retire's publication, trigger and run-lease checks; other actions don't", () => {
  const live = setup(published + `\n"workflows triggers") echo '{"scope":"live","data":[]}';;\n"audiences archive"|"audiences fields") echo '{"ok":true}';;\n"signals pause") echo '{"ok":true}';;`);
  const { f, play, own } = live;
  own("workflow", "wf_mine", play);
  own("audience", "aud_mine", play);
  own("signal", "td_mine", play);
  expect(() => runPersonAction(f, play, ["audiences", "archive", "aud_mine"], true)).toThrow("Unpublish workflow wf_mine in Clay first");
  expect(mutations()).toEqual([]);
  expect(runPersonAction(f, play, ["signals", "pause", "td_mine"], true).exitCode).toBe(0);

  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"workflows get") echo '{"id":"wf_mine","publishedSnapshotId":null}';;\n"workflows triggers") echo '{"scope":"live","data":[{"id":"trg_1"}]}';;\n"audiences archive") echo '{"ok":true}';;`);
  expect(() => runPersonAction(f, play, ["audiences", "archive", "aud_mine"], true)).toThrow("Remove the live trigger assignments");
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"workflows get") echo '{"id":"wf_mine"}';;`);
  expect(() => runPersonAction(f, play, ["audiences", "archive", "aud_mine"], true)).toThrow("Cannot verify publication status");

  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"workflows get") echo '{"id":"wf_mine","publishedSnapshotId":null}';;\n"workflows triggers") echo '{"scope":"live","data":[]}';;\n"audiences archive") echo '{"ok":true}';;`);
  const lock = acquireLease(f, play, "another-process");
  if ("busy" in lock) throw new Error("test lease unexpectedly busy");
  try {
    expect(() => runPersonAction(f, play, ["audiences", "archive", "aud_mine"], true)).toThrow(PlayBusyError);
  } finally {
    lock.release();
  }
  setStatus(f, play, "running", "Build (attempt 1)");
  expect(() => runPersonAction(f, play, ["signals", "pause", "td_mine"], true)).toThrow("is running a stage");
  setStatus(f, play, "stopped", "done");
  expect(runPersonAction(f, play, ["audiences", "archive", "aud_mine"], true).exitCode).toBe(0);
});

test("audiences fields segments is a read, and a field delete is refused while it returns rows or can't be read", () => {
  expect(classify(["audiences", "fields", "segments", "audf_1", "--entity-type", "companies"]).cls).toBe("read");
  expect(classify(["audiences", "fields", "delete", "audf_1", "--entity-type", "companies"]).cls).toBe("gated");
  const { f, client, play, own } = setup(`"audiences fields") case "$3" in segments) echo '{"data":[{"id":"audseg_tier","name":"Tier A"}]}';; *) echo '{"ok":true}';; esac;;`);
  own("field", "audf_fit", play, { entityType: "companies" });
  const del = ["audiences", "fields", "delete", "audf_fit", "--entity-type", "companies"];
  expect(clayx(["audiences", "fields", "segments", "audf_fit", "--entity-type", "companies"], { factory: f, client, stage: "human", play, mode: "live" }).exitCode).toBe(0);
  expect(() => runPersonAction(f, play, del, true)).toThrow("used by 1 saved audience(s) (Tier A)");
  expect(mutations()).toEqual([]);
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences fields") case "$3" in segments) echo '{"ok":true}';; *) echo '{"ok":true}';; esac;;`);
  expect(() => runPersonAction(f, play, del, true)).toThrow("Cannot read which saved audiences use field audf_fit");
  expect(mutations()).toEqual([]);
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences fields") case "$3" in segments) echo '{"data":[]}';; *) echo '{"ok":true}';; esac;;`);
  expect(runPersonAction(f, play, del, true).exitCode).toBe(0);
  expect(mutations()).toEqual(["audiences fields delete audf_fit --entity-type companies"]);
});

test("in the twin, deleting a field a saved audience filters on is refused after the impact read", () => {
  t = tempFactory();
  const f = t.f;
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "score accounts", { id: "score-01" });
  const o = { factory: f, client, stage: "gate_a" as const, play, mode: "twin" as const };
  const field = (clayx(["audiences", "fields", "create", "--entity-type", "companies", "--name", "[GREENWARE] score: fit", "--data-type", "text"], o).json as { id: string }).id;
  const filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: field, dataPath: ["account_entity_field_values", "field", field], operator: "Equal", value: "A", entityType: "ACCOUNT" }] };
  const audience = clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] tier A", "--filter", JSON.stringify(filter)], o);
  expect(audience.exitCode).toBe(0);
  const segments = clayx(["audiences", "fields", "segments", field, "--entity-type", "companies"], { ...o, stage: "human" });
  expect(segments.json).toMatchObject({ data: [{ id: (audience.json as { id: string }).id, name: "[GREENWARE] tier A" }] });
  expect(() => runPersonAction(f, play, ["audiences", "fields", "delete", field, "--entity-type", "companies"], true)).toThrow("used by 1 saved audience(s)");
});

test("Gate A records the existing audiences a plan reuses, and the play that created one keeps it", async () => {
  expect(planExistingAudienceIds("# Plan\n\n## Audiences\n| Role | Audience | Origin | Expected count |\n|---|---|---|---|\n| source | `audseg_abc` (won) | existing | 40 |\n| suppression | audseg_sup | existing, saved in Research | 9 |\n| output | [GREENWARE] x | new | 0 |\n| source | audseg_ignored | net-new | 1 |\n")).toEqual(["audseg_abc", "audseg_sup"]);
  t = tempFactory({ gold: true });
  const f = t.f;
  const client = loadClient(f, "acme");
  const reuser = createPlay(f, "acme", "lookalikes", { id: "lookalikes-01" });
  const creator = createPlay(f, "acme", "segment cut", { id: "cut-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(f, reuser, { runner });
  acceptAllDefaults(f, reuser);
  await advance(f, reuser, { runner });
  decideGate(f, reuser, { gate: "A", decision: "approved" });
  expect(loadSetup(f, reuser)!.existingAudiences).toEqual(["audseg_closedwon45d"]);

  addResource(f, client, { kind: "audience", id: "audseg_closedwon45d", name: "[GREENWARE] closed-won", stage: "gate_a", play: refString(creator), createdAt: "2026-01-01" });
  setStatus(f, creator, "stopped", "done");
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences archive") echo '{"ok":true}';;`);
  const preview = retirePlay(f, creator, false).join("\n");
  expect(preview).toContain("Keep audience audseg_closedwon45d");
  expect(preview).toContain("used by another play (acme/lookalikes-01)");
  const archive = runPersonAction(f, creator, ["audiences", "archive", "audseg_closedwon45d"], true);
  expect(archive.exitCode).toBe(77);
  expect(archive.stderr).toContain("used by another play");
  expect(mutations()).toEqual([]);
});

test("a setup.json signed before this field existed reads as no existing audiences", () => {
  const { f, play, owner } = setup();
  writeJson(join(playDir(f, owner), "setup.json"), signRecord(f.root, { appliedAt: "2026-01-02", fields: {}, audiences: {}, records: {}, external: [] }));
  expect(loadSetup(f, owner)!.existingAudiences).toEqual([]);
  expect(retirePlay(f, play, false).join(" ")).toContain("Preview only");
});
