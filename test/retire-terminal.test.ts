import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, WorkspaceSharedError } from "../src/clay/clayx.ts";
import { addResource, loadResources } from "../src/clay/resources.ts";
import { retirePlay, runPersonAction } from "../src/core/actions.ts";
import { acceptFindings, advance, resetForRetry, runCurrentStage, stopPlay } from "../src/core/engine.ts";
import { addClient, loadClient } from "../src/core/factory.ts";
import { reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, readEvents, refString, savePlay, setStatus } from "../src/core/play.ts";
import { answerQuestion } from "../src/core/questions.ts";
import { applySetup } from "../src/core/setup.ts";
import { agreeing, CLAY_VERSION_LINE, decideShown, fakeClayBin, NOTHING_LIVE, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const original = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (original === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = original;
});

const calls = (root: string) => (existsSync(join(root, "clay-calls.txt")) ? readFileSync(join(root, "clay-calls.txt"), "utf8").split("\n").filter(Boolean) : []);
const gw = (f: TempFactory["f"], args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], {
  env: { ...process.env, GW_HOME: f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1" },
});

function stopped(id = "watch", deliverable?: "function" | "segment") {
  t = tempFactory();
  const f = t.f;
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "watch accounts", { id });
  setStatus(f, savePlay(f, { ...loadPlay(f, play), ...(deliverable ? { deliverable } : {}) }), "stopped", "done with it");
  return { f, client, play };
}

test("a retired play refuses run, retry, reopen, accept, answer, stop and gate decisions, and says so in show and status", async () => {
  const { f, play } = stopped();
  expect(retirePlay(f, play, true).join(" ")).toContain("Retirement cleanup complete: 0 action(s)");
  expect(loadPlay(f, play).status).toBe("retired");
  const refused = (fn: () => unknown) => expect(fn).toThrow("is retired");
  refused(() => resetForRetry(f, play));
  refused(() => resetForRetry(f, play, "research"));
  refused(() => decideShown(f, play, { gate: "B", decision: "approved" }));
  refused(() => reopenGate(f, play, { gate: "A", comment: "again" }));
  refused(() => acceptFindings(f, play, { comment: "fine" }));
  refused(() => stopPlay(f, play, { comment: "stop" }));
  refused(() => answerQuestion(f, play, "Q1", "yes"));
  await expect(advance(f, play)).rejects.toThrow("is retired");
  await expect(runCurrentStage(f, play)).rejects.toThrow("is retired");
  expect(nextStep(f, loadPlay(f, play))).toMatchObject({ action: "none", command: null });
  expect(nextStep(f, loadPlay(f, play)).reason).toContain("retired");
  for (const cmd of ["retry", "run"]) expect(gw(f, [cmd, "acme/watch"]).exitCode).not.toBe(0);
  expect(gw(f, ["retry", "acme/watch"]).stderr.toString()).toContain("is retired");
  expect(gw(f, ["show", "acme/watch"]).stdout.toString()).toContain("retired");
  expect(gw(f, ["status", "acme"]).stdout.toString()).toContain("retired");
  expect(JSON.parse(gw(f, ["status", "--json"]).stdout.toString())[0]).toMatchObject({ status: "retired" });
});

test("retiring a stopped play at Gate B means a later retry can't publish onto its archived audiences", () => {
  const { f, client, play } = stopped();
  addResource(f, client, { kind: "audience", id: "audseg_a", name: "[GREENWARE] A", play: refString(play), stage: "gate_a", createdAt: "2026-01-01", entityType: "companies" });
  expect(retirePlay(f, play, true).join(" ")).toContain("1 action(s)");
  expect(() => resetForRetry(f, play)).toThrow("is retired");
  expect(loadPlay(f, play).status).toBe("retired");
});

test("a retire that stops partway has already retired the play, and resumes without repeating finished cleanup", () => {
  const { f, client, play } = stopped();
  f.config.clay = "live";
  for (const id of ["audseg_1", "audseg_2"]) addResource(f, client, { kind: "audience", id, name: `[GREENWARE] ${id}`, play: refString(play), stage: "gate_a", createdAt: "2026-01-01", entityType: "companies", workspaceId: "ws_demo", mode: "live" });
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[]}';;
"audiences archive") if [ "$3" = audseg_2 ]; then echo '{"error":{"code":"server_error","message":"boom"}}' >&2; exit 1; fi; echo '{"ok":true}';;`);
  expect(() => retirePlay(f, play, true)).toThrow("Retirement stopped at audiences archive audseg_2");
  expect(loadPlay(f, play).status).toBe("retired");
  expect(() => resetForRetry(f, play)).toThrow("is retired");
  expect(loadResources(f, client).filter((r) => r.retiredAt).map((r) => r.id)).toEqual(["audseg_1"]);
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[]}';;
"audiences archive") echo '{"ok":true}';;`);
  const resumed = retirePlay(f, play, true).join(" ");
  expect(resumed).toContain("Already retired: 1 resource(s)");
  expect(resumed).toContain("1 action(s)");
  expect(calls(f.root).filter((c) => c === "audiences archive audseg_1")).toHaveLength(1);
});

test("a resource Clay no longer has counts as already retired, so retire finishes after the field was deleted by hand", () => {
  const { f, client, play } = stopped();
  f.config.clay = "live";
  addResource(f, client, { kind: "field", id: "audf_mine", name: "[GREENWARE] Mine", play: refString(play), stage: "gate_a", createdAt: "2026-01-01", entityType: "companies", workspaceId: "ws_demo", mode: "live" });
  addResource(f, client, { kind: "audience", id: "audseg_gone", name: "[GREENWARE] Gone", play: refString(play), stage: "gate_a", createdAt: "2026-01-01", entityType: "companies", workspaceId: "ws_demo", mode: "live" });
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[]}';;
"audiences fields") case "$3" in list|segments) echo '{"data":[]}';; *) echo '{"ok":true}';; esac;;
"audiences archive") echo '{"error":{"code":"not_found","message":"audience audseg_gone not found"}}' >&2; exit 6;;`);
  expect(runPersonAction(f, play, ["audiences", "fields", "delete", "audf_mine", "--entity-type", "companies"], true).exitCode).toBe(0);
  const out = retirePlay(f, play, true).join(" ");
  expect(out).toContain("Retirement cleanup complete");
  expect(out).not.toContain("audf_mine (");
  expect(loadResources(f, client).every((r) => r.retiredAt)).toBe(true);
});

test("retire previews and finishes on function and workflow plays that created a node group", () => {
  for (const deliverable of ["workflow", "function"] as const) {
    const { f, client, play } = stopped(`p-${deliverable}`);
    const o = { factory: f, client, play, stage: "build" as const, mode: "twin" as const };
    const call = (...args: string[]) => clayx(args, o).json as Record<string, any>;
    const wf = call("workflows", "create", "--name", "Draft").id as string;
    const ids = ["First", "Second"].map((name) => call("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, nodeType: "code" })).nodeId as string);
    call("workflows", "groups", "create", wf, "--node-ids", ids.join(","));
    savePlay(f, { ...loadPlay(f, play), deliverable });
    expect(loadResources(f, client).some((r) => r.kind === "node-group" && r.play === refString(play))).toBe(true);
    const preview = retirePlay(f, play, false).join("\n");
    expect(preview).toContain("Keep node group");
    expect(preview).toContain(`with its workflow ${wf}`);
    expect(retirePlay(f, play, true).join("\n")).toContain("Retirement cleanup complete");
    t.cleanup();
  }
});

test("retire doesn't need a signed snapshot to clean up a finished segment or search play", () => {
  const { f, client, play } = stopped("seg", "segment");
  setStatus(f, loadPlay(f, play), "done", "saved");
  addResource(f, client, { kind: "audience", id: "audseg_seg", name: "[GREENWARE] Seg", play: refString(play), stage: "gate_a", createdAt: "2026-01-01", entityType: "companies" });
  expect(retirePlay(f, play, false).join(" ")).toContain("Archive audience audseg_seg");
});

test("receipts: signals, schedules, alerts, routines and functions land in the registry, and retire lists or cleans each", () => {
  const { f, client, play } = stopped();
  f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"signals create") echo '{"id":"td_watch","runStatus":"Paused","signal":{"id":"td_watch"}}';;
"schedules create") echo '{"id":"0b7c5e7e","status":"active","name":"Weekly check"}';;
"workflows alerts") echo '{"id":"war_1","name":"Notify on failure"}';;
"routines create") echo '{"id":"workflow:wf_fn","type":"workflow","name":"Score"}';;
"workflows groups") echo '{"operation":"published","workflow":{"id":"wf_fn","name":"Score function"}}';;
"signals pause") echo '{"id":"td_watch","runStatus":"Paused"}';;
"schedules update") echo '{"id":"0b7c5e7e","status":"paused"}';;
"workflows get") echo '{"id":"wf_src","publishedSnapshotId":null}';;
"workflows triggers") echo '{"scope":"live","data":[]}';;
${NOTHING_LIVE}`);
  addResource(f, client, { kind: "workflow", id: "wf_src", name: "Source", play: refString(play), stage: "build", createdAt: "2026-01-01", workspaceId: "ws_demo", mode: "live" });
  const act = (...args: string[]) => expect(agreeing((agreed) => runPersonAction(f, play, args, true, { acknowledgeUnowned: ["wf_fn", "audseg_mine"], agreed })).exitCode).toBe(0);
  act("signals", "create", "--type", "News", "--input", '{"audiences":{"segmentIds":["audseg_mine"]}}');
  act("schedules", "create", "--input", '{"name":"Weekly check","prompt":"p"}');
  act("workflows", "alerts", "create", "wf_src", "--input", '{"name":"Notify on failure","metric":"run_error"}');
  act("routines", "create", "workflow", "wf_fn", "--name", "Score");
  act("workflows", "groups", "publish-as-function", "wf_src", "grp_1");
  const mine = loadResources(f, client).filter((r) => r.play === refString(play));
  expect(mine.map((r) => `${r.kind}:${r.id}`).sort()).toEqual([
    "alert:war_1", "function:wf_fn", "routine:workflow:wf_fn", "schedule:0b7c5e7e", "signal:td_watch", "workflow:wf_src",
  ]);
  expect(mine.find((r) => r.kind === "alert")).toMatchObject({ workflowId: "wf_src", name: "Notify on failure" });
  const preview = retirePlay(f, play, false).join("\n");
  expect(preview).toContain("Pause signal td_watch");
  expect(preview).toContain("Pause schedule 0b7c5e7e");
  expect(preview).toContain("Keep alert war_1");
  expect(preview).toContain("Still live in Clay: function wf_fn");
  expect(preview).toContain("Still live in Clay: routine workflow:wf_fn");
  const done = retirePlay(f, play, true).join("\n");
  expect(done).toContain("2 action(s)");
  expect(done).not.toContain("cleanup complete");
  expect(calls(f.root)).toContain("signals pause td_watch");
  expect(calls(f.root)).toContain(`schedules update 0b7c5e7e --input {"status":"paused"}`);
  const after = loadResources(f, client);
  expect(after.filter((r) => r.retiredAt).map((r) => r.kind).sort()).toEqual(["schedule", "signal"]);
  expect(retirePlay(f, play, true).join("\n")).toContain("0 action(s)");
});

function createFake(root: string, answer: string) {
  const bin = join(root, "fake-clay");
  writeFileSync(bin, `#!/usr/bin/env bash
${CLAY_VERSION_LINE}
echo "$*" >> "${root}/clay-calls.txt"
case "$1 $2" in
  "workflows create")
    n=$(( $(cat "${root}/wfs" 2>/dev/null | wc -l) + 1 )); echo "wf_c$n" >> "${root}/wfs"
    ${answer}
    ;;
  "workflows list")
    items=$(while read id; do printf '{"id":"%s","name":"probe","createdAt":"%s","publishedSnapshotId":null},' "$id" "$(date -u +%FT%TZ)"; done < "${root}/wfs" 2>/dev/null)
    printf '{"data":[%s],"workspace":{"id":"ws_demo"}}\\n' "\${items%,}";;
  "workflows triggers") echo '{"scope":"live","data":[],"workspace":{"id":"ws_demo"}}';;
  *) echo '{"workspace":{"id":"ws_demo"}}';;
esac
`);
  chmodSync(bin, 0o755);
  return bin;
}
const created = () => `printf '{"id":"wf_c%s","name":"probe","publishedSnapshotId":null,"workspace":{"id":"ws_demo"}}\\n' "$n"`;

test("a create that times out leaves a pending entry, and the next create of that name adopts what Clay holds instead of duplicating it", () => {
  t = tempFactory();
  const f = t.f;
  f.config.clay = "live";
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "Orphan probe");
  process.env.GW_CLAY_BIN = createFake(f.root, `[ "$n" = 1 ] && sleep 3; ${created()}`);
  const o = { factory: f, client, play, mode: "live" as const, stage: "build" as const };
  const first = clayx(["workflows", "create", "--name", "probe"], { ...o, timeoutMs: 1000 });
  expect(first.exitCode).toBe(81);
  expect(loadResources(f, client)).toMatchObject([{ kind: "workflow", name: "probe", pending: true, play: refString(play) }]);
  const second = clayx(["workflows", "create", "--name", "probe"], o);
  expect(second.exitCode).toBe(0);
  expect(second.json).toMatchObject({ id: "wf_c1", name: "probe" });
  expect(calls(f.root).filter((c) => c.startsWith("workflows create"))).toHaveLength(1);
  const registry = loadResources(f, client);
  expect(registry).toHaveLength(1);
  expect(registry[0]).toMatchObject({ kind: "workflow", id: "wf_c1", play: refString(play) });
  expect(registry[0]!.pending).toBeUndefined();
  expect(clayx(["workflows", "get", "wf_c1"], o).denied).toBeUndefined();
  expect(readEvents(f, play).some((e) => e.type === "note" && (e.data as { adopted?: unknown }).adopted)).toBe(true);
}, 20_000);

test("a pending create that Clay never made is dropped, and the create then runs once", () => {
  t = tempFactory();
  const f = t.f;
  f.config.clay = "live";
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "Orphan probe");
  process.env.GW_CLAY_BIN = createFake(f.root, `${created()}`);
  addResource(f, client, { kind: "workflow", id: "pending:workflow:probe", name: "probe", pending: true, play: refString(play), stage: "build", createdAt: "2026-01-01", mode: "live" });
  const made = clayx(["workflows", "create", "--name", "probe"], { factory: f, client, play, mode: "live", stage: "build" });
  expect(made.exitCode).toBe(0);
  expect(loadResources(f, client).map((r) => r.id)).toEqual(["wf_c1"]);
});

test("an unreadable create answer, and an audience answered as {data:{…}}, leave pending entries rather than nothing", () => {
  t = tempFactory();
  const f = t.f;
  f.config.clay = "live";
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "Orphan probe");
  const o = { factory: f, client, play, mode: "live" as const, stage: "build" as const };
  process.env.GW_CLAY_BIN = createFake(f.root, "echo 'created, probably'");
  const garbled = clayx(["workflows", "create", "--name", "garbled"], o);
  expect([garbled.exitCode, JSON.parse(garbled.stderr).error.code]).toEqual([5, "answer_cut_off"]);
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences create") echo '{"data":{"id":"audseg_wrapped","name":"[GREENWARE] Wrapped"}}';;`);
  clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] Wrapped", "--filter", "{}"], { ...o, stage: "gate_a" });
  expect(loadResources(f, client).map((r) => `${r.kind}:${r.name}:${r.pending}`).sort()).toEqual(["audience:[GREENWARE] Wrapped:true", "workflow:garbled:true"]);
});

test("several matches by name leave the pending entry in place and refuse the create", () => {
  t = tempFactory();
  const f = t.f;
  f.config.clay = "live";
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "Orphan probe");
  process.env.GW_CLAY_BIN = createFake(f.root, `${created()}`);
  writeFileSync(join(f.root, "wfs"), "wf_a\nwf_b\n");
  addResource(f, client, { kind: "workflow", id: "pending:workflow:probe", name: "probe", pending: true, play: refString(play), stage: "build", createdAt: "2026-01-01", mode: "live" });
  const made = clayx(["workflows", "create", "--name", "probe"], { factory: f, client, play, mode: "live", stage: "build" });
  expect(made.exitCode).toBe(77);
  expect(JSON.parse(made.stderr).error.code).toBe("pending_create_unresolved");
  expect(calls(f.root).filter((c) => c.startsWith("workflows create"))).toHaveLength(0);
  expect(loadResources(f, client)[0]?.pending).toBe(true);
});

test("retire reads a pending create back by name, adopts it and cleans it up", () => {
  const { f, client, play } = stopped();
  f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[{"id":"audseg_late","name":"[GREENWARE] Late","entityType":"companies","createdAt":"2026-01-01T00:00:01.000Z"}]}';;
"audiences archive") echo '{"ok":true}';;`);
  addResource(f, client, { kind: "audience", id: "pending:audience:[GREENWARE] Late", name: "[GREENWARE] Late", entityType: "companies", pending: true, since: "2026-01-01T00:00:00.000Z", play: refString(play), stage: "gate_a", createdAt: "2026-01-01", workspaceId: "ws_demo", mode: "live" });
  // Nobody has confirmed it, so confirming takes the code of the preview that names it.
  expect(() => retirePlay(f, play, true)).toThrow("Greenware judges audience audseg_late to be this play's own");
  const shown = /--shown ([0-9a-f]{6})$/.exec(retirePlay(f, play, false).join(" "))![1];
  expect(retirePlay(f, play, true, shown).join(" ")).toContain("1 action(s)");
  expect(calls(f.root)).toContain("audiences archive audseg_late");
  expect(loadResources(f, client)).toMatchObject([{ id: "audseg_late", retiredAt: expect.any(String) }]);
});

test("retire leaves an audience alone that was there before the create whose name it has, or that Clay doesn't date (ORCHID-761)", () => {
  for (const [dated, says] of [[',"createdAt":"2025-06-01T00:00:00.000Z"', "audseg_theirs of that name was in Clay before the create of audience \"Theirs\", so it stays as it is"], ["", "Clay doesn't say when it was created"]] as const) {
    const { f, client, play } = stopped();
    f.config.clay = "live";
    process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[{"id":"audseg_theirs","name":"Theirs","entityType":"companies"${dated}}]}';;
"audiences archive") echo '{"ok":true}';;`);
    addResource(f, client, { kind: "audience", id: "pending:audience:Theirs", name: "Theirs", entityType: "companies", pending: true, since: "2026-01-01T00:00:00.000Z", play: refString(play), stage: "gate_a", createdAt: "2026-01-01", mode: "live" });
    expect(retirePlay(f, play, true).join(" ")).toContain(says);
    expect(calls(f.root).some((c) => c.startsWith("audiences archive"))).toBe(false);
    t.cleanup();
  }
});

test("retire refuses a shared workspace before reading back a pending create", () => {
  const { f, client, play } = stopped();
  f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[{"id":"audseg_late","name":"[GREENWARE] Late","entityType":"companies"}]}';;
"audiences archive") echo '{"ok":true}';;`);
  addResource(f, client, { kind: "audience", id: "pending:audience:[GREENWARE] Late", name: "[GREENWARE] Late", entityType: "companies", pending: true, play: refString(play), stage: "gate_a", createdAt: "2026-01-01", workspaceId: "ws_demo", mode: "live" });
  addClient(f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo" });
  const before = loadResources(f, client);
  for (const confirm of [false, true]) {
    let error: unknown;
    try {
      retirePlay(f, play, confirm);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(WorkspaceSharedError);
    expect((error as WorkspaceSharedError).code).toBe("workspace_shared");
    expect((error as Error).message).toContain("No cleanup was performed.");
  }
  expect(calls(f.root)).toEqual([]);
  expect(loadResources(f, client)).toEqual(before);
  expect(loadPlay(f, play).status).toBe("stopped");
});

test("concurrent plays of one client keep every registry entry", async () => {
  t = tempFactory();
  const start = Date.now() + 1500;
  const procs = ["a", "b", "c", "d"].map((who) => Bun.spawn(["bun", join(import.meta.dir, "registry-worker.ts"), t.f.root, who, String(start)], { env: { ...process.env, GW_HOME: t.f.root } }));
  for (const p of procs) expect(await p.exited).toBe(0);
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toHaveLength(100);
}, 30_000);

test("the shared stage prompt never tells an agent to retry a timed-out write", () => {
  const prompt = readFileSync(join(import.meta.dir, "../prompts/stages/_common.md"), "utf8");
  const row = prompt.split("\n").find((l) => l.startsWith("| `timeout`"))!;
  expect(row).toContain("never retry it; read back first");
  expect(row).not.toContain("Retry once");
});

test("Gate A setup refuses an audience create answer without a usable id, and registers the write that may have landed", () => {
  t = tempFactory();
  const f = t.f;
  f.config.clay = "live";
  const play = createPlay(f, "acme", "Marked audience", { id: "marked" });
  writeFileSync(join(playDir(f, play), "prereqs.json"), JSON.stringify({
    fields: [{ entityType: "companies", name: "[GREENWARE] Marker", dataType: "text", purpose: "mark" }],
    audiences: [{ entityType: "companies", name: "[GREENWARE] Marked", description: "marked", filter: "field:[GREENWARE] Marker=yes" }],
  }));
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences list") echo '{"data":[]}';;
"audiences fields") if [ "$3" = list ]; then echo '{"data":[]}'; else echo '{"id":"audf_1","name":"[GREENWARE] Marker","dataType":"text","entityType":"companies"}'; fi;;
"audiences create") echo '{"data":{"id":"audseg_wrapped","name":"[GREENWARE] Marked"}}';;`);
  expect(() => applySetup(f, play, "hash")).toThrow("Clay returned an invalid audience");
  const registry = loadResources(f, loadClient(f, "acme"));
  expect(registry.find((r) => r.kind === "field")).toMatchObject({ id: "audf_1" });
  expect(registry.find((r) => r.kind === "audience")).toMatchObject({ pending: true, name: "[GREENWARE] Marked" });
});
