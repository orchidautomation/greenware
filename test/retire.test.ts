import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownedResources } from "../src/clay/actions.ts";
import { clayx } from "../src/clay/clayx.ts";
import * as liveness from "../src/clay/liveness.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { addResource, loadResources, type ResourceKind, updateResources } from "../src/clay/resources.ts";
import { retirePlay, runPersonAction } from "../src/core/actions.ts";
import { loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { signRecord } from "../src/core/integrity.ts";
import { acquireLease } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, refString, savePlay, setStatus } from "../src/core/play.ts";
import { decideConfirmed, factoryAtGateA, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";
import { addWorkflow, clonePlay, editTwin, pauseTriggers, publishedPlay, unpublish } from "./twin-post-publish.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const original = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (original === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = original;
});

function setup(simulate = false) {
  t = tempFactory();
  const f = t.f;
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "watch companies", { id: "watch" });
  const other = createPlay(f, "acme", "another play", { id: "other" });
  const own = (kind: ResourceKind, id: string, name: string, owner: string | null = refString(play)) => addResource(f, client, {
    kind, id, name, stage: "gate_a", play: owner, createdAt: "2026-01-01", entityType: "companies",
  });
  let privateField = "fld_private";
  let privateAudience = "aud_watch";
  if (simulate) {
    const opts = { factory: f, client, stage: "gate_a" as const, play, mode: "twin" as const };
    const field = clayx(["audiences", "fields", "create", "--entity-type", "companies", "--name", "[GREENWARE] Watch marker", "--data-type", "text"], opts);
    const segment = clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] Watch", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[]}'], opts);
    expect([field.exitCode, segment.exitCode]).toEqual([0, 0]);
    privateField = (field.json as { id: string }).id;
    privateAudience = (segment.json as { id: string }).id;
  } else {
    own("audience", privateAudience, "[GREENWARE] Watch");
    own("field", privateField, "[GREENWARE] Watch marker");
  }
  own("audience", "aud_other", "[GREENWARE] Another", refString(other));
  own("field", "fld_shared", "[GREENWARE] Play Status");
  own("field", "fld_reused", "[GREENWARE] Reused marker");
  own("field", "fld_person", "[GREENWARE] Person-created", null);
  writeJson(join(playDir(f, other), "setup.json"), signRecord(f.root, {
    appliedAt: "2026-01-02", fields: { "[GREENWARE] Reused marker": "fld_reused" }, audiences: {}, records: {}, external: [],
  }));
  return { f, play, other, own, client, privateField, privateAudience };
}

test("gw retire previews the play's IDs, then archives and hides exactly the private ones", () => {
  const { f, play, client, privateField, privateAudience } = setup(true);
  const opts = { factory: f, client, play, stage: "build" as const, mode: "twin" as const };
  const wf = clayx(["workflows", "create", "--name", "Watch"], opts).json as { id: string };
  const cli = (args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1" },
  });
  expect(cli(["retire", "watch", "--confirm"]).stderr.toString()).toContain("Stop this play");
  setStatus(f, play, "stopped", "finished with this play");
  expect(cli(["action", "watch", "--", "signals", "pause", "td_demo", "--confirm"]).stderr.toString()).toContain("pass --confirm");
  const action = cli(["action", "watch", "--confirm", "--", "signals", "create", "--type", "JobChange", "--input", JSON.stringify({ segmentIds: [privateAudience], entityType: "CONTACT" })]);
  expect(action.exitCode).toBe(0);
  const signalId = (JSON.parse(action.stdout.toString()) as { id: string }).id;
  expect(JSON.parse(action.stdout.toString())).toMatchObject({ runStatus: "Paused" });
  const preview = cli(["retire", "watch"]);
  expect(preview.exitCode).toBe(0);
  const lines = preview.stdout.toString();
  expect(lines).toContain(`Keep unpublished workflow ${wf.id}`);
  expect(lines).toContain("Preview only");
  expect(lines).toContain("shared ledger field");
  expect(lines).toContain("used by another play");
  expect(lines).not.toContain("fld_person");
  expect(lines).not.toContain("aud_other");
  const writes = () => readEvents(f, play).filter((e) => e.type === "clay.call" && e.data.confirmedBy).map((e) => e.data.args);
  expect(writes()).toEqual([["signals", "create"]]);
  const result = cli(["retire", "watch", "--confirm"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("3 action(s)");
  expect(writes()).toHaveLength(4);
  expect(readEvents(f, play).at(-1)?.data.retirement).toMatchObject({ actions: expect.arrayContaining([
    ["audiences", "archive", privateAudience], ["audiences", "fields", "update", privateField, "--entity-type", "companies", "--hidden", "true"], ["signals", "pause", signalId],
  ]) });
  const human = { ...opts, stage: "human" as const };
  const fields = clayx(["audiences", "fields", "list", "--entity-type", "companies", "--include-system"], human).json as { data: unknown[] };
  expect(fields.data).toContainEqual(expect.objectContaining({ id: privateField, hidden: true }));
  const segments = clayx(["audiences", "list", "--entity-type", "companies"], human).json as { data: unknown[] };
  expect(segments.data).not.toContainEqual(expect.objectContaining({ id: privateAudience }));
  expect(existsSync(join(playDir(f, play), "state.json"))).toBe(true);
});

test("neither single-action cleanup nor bulk retirement may touch shared, reused or unowned resources", () => {
  const { f, play, other } = setup();
  const del = (id: string, entity = "companies") => runPersonAction(f, play, ["audiences", "fields", "delete", id, "--entity-type", entity], true);
  expect(del("fld_shared").stderr).toContain("shared ledger field");
  expect(del("fld_reused").stderr).toContain("used by another play");
  expect(del("fld_person").stderr).toContain("not owned by this play");
  expect(del("fld_private", "people").stderr).toContain("recorded entity type");
  expect(runPersonAction(f, play, ["audiences", "archive", "aud_other"], true).stderr).toContain("not owned by this play");
  const lock = acquireLease(f, play, "another-process");
  if ("busy" in lock) throw new Error("test lease unexpectedly busy");
  try {
    expect(() => retirePlay(f, play, true)).toThrow("being run");
  } finally {
    lock.release();
  }
  writeFileSync(join(playDir(f, other), "setup.json"), "{}");
  expect(() => retirePlay(f, play, true)).toThrow(
    "Cannot verify setup.json for acme/other, so gw can't tell which audiences and fields it uses: restore plays/acme/other/setup.json from git or undo the edit, then run this again.",
  );
});

test("a live play without its setup.json stops a neighbour's cleanup, which could take what the live one uses (ORCHID-787)", () => {
  const { f, play, other, client, privateAudience, privateField } = setup();
  setStatus(f, play, "stopped");
  const record = join(playDir(f, other), "setup.json");
  const was = readFileSync(record, "utf8");
  rmSync(record);
  // Not live yet: nothing runs on what it reuses, and Gate A writes the file.
  expect(ownedResources(f, play).find(({ resource: r }) => r.id === "fld_reused")?.keep).toBeNull();
  writeJson(join(playDir(f, other), "published.json"), { workflowId: "wf_other", publishedAt: "2026-01-03T00:00:00.000Z" });
  // Only published.json, which anyone can edit, names the workflow: that Clay has none of that id doesn't show that one was deleted.
  const says = /acme\/other was published and has no setup\.json, and gw can't tell whether it still runs \(Clay shows no workflow wf_other, and resources\.json doesn't list it as one gw made, so nobody can tell whether it was deleted\), so gw can't tell which of acme\/watch's audiences and fields it uses: restore plays\/acme\/other\/setup\.json from git, then run this again\. Without a copy, look in Clay which audiences and fields acme\/other uses before you archive or hide any there yourself\.$/;
  for (const confirm of [false, true]) expect(() => retirePlay(f, play, confirm)).toThrow(says);
  expect(() => runPersonAction(f, play, ["audiences", "archive", privateAudience], true)).toThrow(says);
  expect(() => runPersonAction(f, play, ["audiences", "fields", "delete", privateField, "--entity-type", "companies"], true)).toThrow(says);
  expect(loadResources(f, client).filter((r) => r.retiredAt)).toEqual([]);
  // Back in its place, it says what the live play reuses; and a retired play uses nothing any more.
  writeFileSync(record, was);
  expect(ownedResources(f, play).find(({ resource: r }) => r.id === "fld_reused")?.keep).toContain("used by another play (acme/other)");
  rmSync(record);
  setStatus(f, other, "stopped"); // stopped, but it may still run in Clay
  expect(() => ownedResources(f, play)).toThrow(says);
  setStatus(f, other, "retired");
  expect(() => ownedResources(f, play)).not.toThrow();
});

/** Two finished plays, each with audiences of its own in the twin. */
async function twoFinished(audiences = 1) {
  t = tempFactory();
  const f = t.f;
  const first = await publishedPlay(f);
  const second = clonePlay(f, first.ref, "second");
  const client = loadClient(f, "acme");
  addResource(f, client, { stage: "build", play: "acme/second", createdAt: "2026-01-01", kind: "workflow", id: second.workflowId, name: "Second", workspaceId: "ws_demo", mode: "twin" });
  const opts = { factory: f, client, stage: "gate_a" as const, play: second.ref, mode: "twin" as const };
  for (let i = 0; i < audiences; i++) {
    const created = clayx(["audiences", "create", "--entity-type", "companies", "--name", `[GREENWARE] Second${i || ""}`, "--filter", '{"type":"GroupOp","combinationMode":"And","items":[]}'], opts);
    expect(created.exitCode).toBe(0);
  }
  return { f, client, a: { ref: first.ref, wf: first.workflowId }, b: { ref: second.ref, wf: second.workflowId } };
}
const loseSetup = (f: TempFactory["f"], ref: PlayRef) => rmSync(join(playDir(f, ref), "setup.json"));

test("two finished plays that both lost their setup.json retire, one after the other, once Clay shows both unpublished (ORCHID-787)", async () => {
  const { f, client, a, b } = await twoFinished();
  const plays = [a, b];
  for (const { ref } of plays) loseSetup(f, ref);
  const refused = (x: PlayRef, by: PlayRef, wf: string) =>
    expect(() => retirePlay(f, x, false)).toThrow(new RegExp(`${refString(by)} is live and has no setup\\.json, so gw can't tell which of ${refString(x)}'s .* If ${refString(by)} shouldn't run any more: Unpublish workflow ${wf} in Clay first`));
  refused(a.ref, b.ref, b.wf);
  refused(b.ref, a.ref, a.wf);
  // Only what Clay shows counts: an answer it doesn't give is not "unpublished".
  for (const { wf } of plays) {
    unpublish(f, wf);
    pauseTriggers(f, wf);
  }
  injectFault(f.root, { command: "workflows get", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 1 });
  expect(() => ownedResources(f, a.ref)).toThrow(/acme\/second was published and has no setup\.json, and gw couldn't read in Clay whether it still runs \(.*try later/);
  for (const { ref } of plays) {
    expect(retirePlay(f, ref, false).join("\n")).toContain("Archive audience");
    expect(retirePlay(f, ref, true).at(-1)).toContain("The play is retired");
    expect(loadPlay(f, ref).status).toBe("retired");
  }
  expect(loadResources(f, client).filter((r) => (r.kind === "audience" || r.kind === "field") && r.play && !r.retiredAt).map((r) => r.name)).toEqual(expect.not.arrayContaining(["[GREENWARE] Second"]));
}, 60_000);

test("a workflow deleted in Clay stops neither its own play's cleanup nor a neighbour's, unless gw looks elsewhere than where it made it (ORCHID-787)", async () => {
  const { f, client, a, b } = await twoFinished();
  for (const { ref } of [a, b]) loseSetup(f, ref);
  editTwin(f, (s) => {
    for (const { wf } of [a, b]) delete s.workflows[wf];
  });
  const entry = loadResources(f, client).find((r) => r.id === b.wf)!;
  const recordedAs = (over: Partial<typeof entry>) => updateResources(f, client, (all) => all.map((r) => (r.id === b.wf ? { ...entry, ...over } : r)));
  // Made in another workspace or mode, or nobody knows where: Clay's "not found" says nothing about it.
  for (const [over, why] of [
    [{ workspaceId: "ws_old" }, /it was made in workspace ws_old, and the client is pinned to ws_demo, so nobody can tell whether it was deleted\).*To have gw look where it was made: set clayWorkspaceId to ws_old in clients\/acme\/client\.yaml and sign in there with gw client login acme\. Then run this again\./],
    [{ mode: "live" }, /it was made in live mode, and gw runs in twin mode, .*have gw run in live mode \(clay: in factory\.yaml, or GW_CLAY\)\. Then run this again\./],
    [{ workspaceId: undefined, mode: undefined }, /it was recorded without its workspace and mode, so nobody can tell/],
  ] as const) {
    recordedAs(over);
    for (const confirm of [false, true]) expect(() => retirePlay(f, a.ref, confirm)).toThrow(why);
  }
  // The play itself, too, when its own record doesn't say where.
  expect(() => retirePlay(f, b.ref, true)).toThrow(/it was recorded without its workspace and mode, .* leave the play as it is\. No cleanup was performed\./);
  expect(loadPlay(f, b.ref).status).toBe("done");
  recordedAs({});
  // The signed snapshot and resources.json name it, also when published.json is gone.
  const published = join(playDir(f, b.ref), "published.json");
  const was = readFileSync(published, "utf8");
  rmSync(published);
  expect(() => ownedResources(f, a.ref)).not.toThrow();
  writeFileSync(published, was);
  for (const { ref, wf } of [a, b]) {
    expect(retirePlay(f, ref, false).join("\n")).toMatch(new RegExp(`Workflow ${wf} .*was deleted in Clay: nothing to do there\\.`));
    expect(retirePlay(f, ref, true).at(-1)).toContain("The play is retired");
  }
  expect(loadResources(f, client).filter((r) => r.play === "acme/second" && r.kind === "audience").every((r) => r.retiredAt)).toBe(true);
}, 60_000);

test("a deleted workflow made in live mode: twin mode refuses, and the step it names works (ORCHID-787)", () => {
  const { f, play, other, client } = setup();
  setStatus(f, play, "stopped");
  rmSync(join(playDir(f, other), "setup.json"));
  writeJson(join(playDir(f, other), "published.json"), { workflowId: "wf_other", publishedAt: "2026-01-03T00:00:00.000Z" });
  addResource(f, client, { kind: "workflow", id: "wf_other", name: "Other", stage: "build", play: refString(other), createdAt: "2026-01-01", workspaceId: "ws_demo", mode: "live" });
  expect(() => ownedResources(f, play)).toThrow("have gw run in live mode");
  f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"workflows get") echo '{"error":{"code":"not_found","message":"No workflow"}}' >&2; exit 6;;`);
  expect(() => ownedResources(f, play)).not.toThrow();
});

test("a neighbour without setup.json that Clay shows unpublished may still run: a live trigger only the draft list has, or a live workflow that calls it (ORCHID-787)", async () => {
  const { f, a, b } = await twoFinished();
  loseSetup(f, b.ref);
  unpublish(f, b.wf);
  pauseTriggers(f, b.wf);
  expect(() => ownedResources(f, a.ref)).not.toThrow();
  const trigger = { id: "trg_draft", nodeId: "tn_draft", triggerType: "webhook", status: "live", settings: {} };
  editTwin(f, (s) => void s.workflows[b.wf]!.triggers.push(trigger));
  const says = "acme/second may still run in Clay (its draft, wf_second, has live triggers: webhook trg_draft) and has no setup.json, so gw can't tell";
  for (const confirm of [false, true]) expect(() => retirePlay(f, a.ref, confirm)).toThrow(says);
  expect(() => ownedResources(f, a.ref)).toThrow("If acme/second shouldn't run any more: pause or delete them in Clay. Then run this again.");
  editTwin(f, (s) => void (s.workflows[b.wf]!.triggers.at(-1)!.status = "paused"));
  expect(() => ownedResources(f, a.ref)).not.toThrow();
  addWorkflow(f, "wf_caller", "Morning run", { calls: b.wf });
  expect(() => ownedResources(f, a.ref)).toThrow('acme/second may still run in Clay (the live workflow "Morning run", wf_caller, calls it) and has no setup.json');
  unpublish(f, "wf_caller");
  // Which workflows are live has to be read, too.
  injectFault(f.root, { command: "workflows list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 1 });
  expect(() => ownedResources(f, a.ref)).toThrow(/was published and has no setup\.json, and gw couldn't read in Clay whether it still runs \(couldn't list the client's other workflows/);
  expect(() => ownedResources(f, a.ref)).not.toThrow();
}, 60_000);

test("a read that fails after the first of three audiences: the message says how far it got, and the command it prints finishes it (ORCHID-787)", async () => {
  const { f, client, a, b } = await twoFinished(3);
  loseSetup(f, a.ref);
  for (const { wf } of [a, b]) {
    unpublish(f, wf);
    pauseTriggers(f, wf);
  }
  const archived = () => loadResources(f, client).filter((r) => r.kind === "audience" && r.play === "acme/second" && r.retiredAt).length;
  const cli = (args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1", GW_NO_NOTICES: "1" },
  });
  // What the neighbour's workflow is in Clay stops being readable once the first audience is archived.
  const read = spyOn(liveness, "workflowLiveness");
  const real = read.getMockImplementation();
  read.mockImplementation((...x) => {
    if (x[3] === a.wf && archived() === 1) throw new Error("Cannot verify publication status: try later");
    return real!(...x);
  });
  let message = "";
  try {
    retirePlay(f, b.ref, true);
  } catch (e) {
    message = (e as Error).message;
  } finally {
    read.mockRestore();
  }
  expect(message).toMatch(/^Retirement stopped at audiences archive \S+: acme\/\S+ was published and has no setup\.json, .*try later.*Earlier successful actions are in the ledger\. Inspect Clay, then run gw retire acme\/second again/);
  expect([archived(), loadPlay(f, b.ref).status]).toEqual([1, "retired"]);
  const preview = cli(["retire", "acme/second"]);
  expect(preview.stdout.toString()).toContain("Already retired: 1 resource(s).");
  const confirm = /gw (retire acme\/second --confirm --shown \S+)/.exec(preview.stdout.toString())![1]!;
  expect(cli(confirm.split(" ")).exitCode).toBe(0);
  expect(archived()).toBe(3);
}, 90_000);

test("a published play without setup.json whose state.json can't be read either stops a neighbour's cleanup (ORCHID-787)", async () => {
  const { f, a, b } = await twoFinished();
  const state = join(playDir(f, b.ref), "state.json");
  const was = readFileSync(state, "utf8");
  const setupFile = join(playDir(f, b.ref), "setup.json");
  const record = readFileSync(setupFile, "utf8");
  const says = "acme/second was published, has no setup.json, and its state.json can't be read, so gw can't tell which of acme/lookalikes's audiences and fields it uses: restore plays/acme/second/state.json from git, then run this again.";
  rmSync(setupFile);
  for (const damage of [() => writeFileSync(state, was.slice(0, 40)), () => rmSync(state)]) {
    damage();
    for (const confirm of [false, true]) expect(() => retirePlay(f, a.ref, confirm)).toThrow(says);
  }
  // state.json back: Clay is asked, as for any other play. setup.json back: it says what the play uses, with or without state.json.
  writeFileSync(state, was);
  expect(() => ownedResources(f, a.ref)).toThrow("acme/second is live and has no setup.json");
  writeFileSync(setupFile, record);
  const kept = ownedResources(f, a.ref).filter((x) => x.keep?.includes("used by another play (acme/second)")).map((x) => x.resource.id);
  expect(kept.length).toBeGreaterThan(0);
  rmSync(state);
  expect(ownedResources(f, a.ref).filter((x) => x.keep?.includes("used by another play (acme/second)")).map((x) => x.resource.id)).toEqual(kept);
}, 60_000);

test("so does a play in flight past Gate A, until it is stopped, or Gate A has written the file again (ORCHID-787)", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  const flying = { client: "acme", id: "p-01" };
  const approve = () => decideConfirmed(f, flying, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  const watch = createPlay(f, "acme", "watch companies", { id: "watch" });
  setStatus(f, watch, "stopped");
  addResource(f, loadClient(f, "acme"), { kind: "audience", id: "aud_watch", name: "[GREENWARE] Watch", stage: "gate_a", play: "acme/watch", createdAt: "2026-01-01", entityType: "companies" });
  const cleanup = () => ownedResources(f, watch);
  const record = join(playDir(f, flying), "setup.json");
  // At Gate A for the first time, or only ever rejected there, it has made and chosen nothing.
  expect(cleanup).not.toThrow();
  approve();
  expect(cleanup).not.toThrow();
  rmSync(record);
  const says = "acme/p-01 is past Gate A and has no setup.json, so gw can't tell which of acme/watch's audiences and fields it uses: restore plays/acme/p-01/setup.json from git, then run this again. Without a copy, a person has Gate A write it again";
  for (const confirm of [false, true]) expect(() => retirePlay(f, watch, confirm)).toThrow(says);
  // The ways on, with no copy of the file: stop it, or approve Gate A again.
  const at = loadPlay(f, flying);
  setStatus(f, at, "stopped");
  expect(cleanup).not.toThrow();
  savePlay(f, { ...at, stage: "gate_a", status: "gate" });
  expect(cleanup).toThrow(says);
  approve();
  expect(existsSync(record)).toBe(true);
  expect(cleanup).not.toThrow();
});

test("published or unknown publication status blocks every cleanup write; no substitute delete", () => {
  const { f, play, own } = setup();
  f.config.clay = "live";
  setStatus(f, play, "stopped");
  own("workflow", "wf_watch", "Watch");
  const calls = join(f.root, "clay-calls.txt");
  for (const [reply, reason] of [
    ['{"id":"wf_watch","publishedSnapshotId":"snap_live"}', "Unpublish workflow wf_watch in Clay first"],
    ['{"id":"wf_watch"}', "Cannot verify publication status"],
    ['{"id":"wf_watch","publishedSnapshotId":null}', "Remove the live trigger assignments"],
  ] as const) {
    process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"workflows get") echo '${reply}';;\n"workflows triggers") echo '{"scope":"live","data":[{"id":"trg_live"}]}';;`);
    expect(() => retirePlay(f, play, true)).toThrow(reason);
    expect(readFileSync(calls, "utf8")).not.toMatch(/audiences archive|fields (update|delete)|workflows delete/);
  }
});

test("retirement refuses registry entries created in a different workspace or mode", () => {
  const { f, play, client } = setup();
  setStatus(f, play, "stopped");
  for (const provenance of [{ mode: "twin" as const, workspaceId: "elsewhere" }, { mode: "live" as const, workspaceId: "ws_demo" }]) {
    addResource(f, client, { kind: "audience", id: "audseg_old", name: "[GREENWARE] Old", play: refString(play), stage: "research", createdAt: "2026-01-02", ...provenance });
    expect(() => retirePlay(f, play, true)).toThrow("different workspace or Clay mode");
  }
  expect(readEvents(f, play).some((e) => e.data.confirmedBy)).toBe(false);
});

test("retirement stops on an unconfirmed Clay result; a retry only repeats idempotent cleanup", () => {
  const { f, play } = setup();
  f.config.clay = "live";
  setStatus(f, play, "stopped");
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, '"audiences list") echo \'{"data":[]}\';;\n"audiences archive") echo \'{"ok":true}\';;\n"audiences fields") case "$3" in list) echo \'{"data":[]}\';; *) echo \'{"ok":false}\';; esac;;');
  expect(() => retirePlay(f, play, true)).toThrow("Retirement stopped");
  expect(readEvents(f, play).some((e) => e.data.retirement)).toBe(false);
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, '"audiences archive") echo \'{"ok":true}\';;\n"audiences fields") case "$3" in list|segments) echo \'{"data":[]}\';; *) echo \'{"ok":true}\';; esac;;');
  const resumed = retirePlay(f, play, true).join(" ");
  expect(resumed).toContain("Already retired: 1 resource(s)");
  expect(resumed).toContain("1 action(s)");
  expect(runPersonAction(f, play, ["audiences", "fields", "delete", "fld_private", "--entity-type", "companies"], true).exitCode).toBe(0);
});
