import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { uptime } from "node:os";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_DENIED, EXIT_TIMEOUT } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { holdDrafts } from "../src/core/draft-lock.ts";
import { hostName, procStartTime } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, refString } from "../src/core/play.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { errorOf, HARMLESS, liveDraft, SENDS, TEST_STEP, TO_SLACK, WF } from "./helpers-live-draft.ts";

/**
 * A test runs the draft that was judged: no edit through gw lands between the check and the run, from any process
 * (ORCHID-752). The stand-in Clay starts the other command at the worst moment, in a process of its own.
 */
setDefaultTimeout(120_000);

let d: ReturnType<typeof liveDraft> | undefined;
afterEach(() => {
  d?.t.cleanup();
  d = undefined;
  delete process.env.GW_CLAY_BIN;
});

/** Shell that runs one more gw call in another process, once, and keeps its answer in `other.json`. */
const another = (args: string[]) => `if [ ! -e "$root/other.json" ]; then echo '{}' > "$root/other.json"; "${process.execPath}" "${join(import.meta.dir, "helpers-second-call.ts")}" "$root" '${JSON.stringify(args)}'; fi`;
const other = () => JSON.parse(d!.read("other.json")) as { exitCode: number; stderr: string };
const holders = () => { const dir = join(d!.t.f.root, ".greenware", "locks", "drafts", "acme"); return existsSync(dir) ? readdirSync(dir) : []; };

test("an edit sent while a test runs is refused, and no message leaves: the test runs the draft that was judged", () => {
  d = liveDraft({ test: another(TO_SLACK) });
  expect(d.run(TEST_STEP).stderr).toBe("");
  expect(d.read("outside")).toBe("");
  expect(JSON.parse(d.read("draft.json"))).toEqual(HARMLESS);
  expect(other().exitCode).toBe(EXIT_DENIED);
  expect(errorOf(other())).toMatchObject({ code: "draft_busy", details: { retryable: true, hint: expect.stringContaining("run the same command again") } });
  // Nothing failed: the play is where it was, and the same edit goes through once the test has returned.
  expect(loadPlay(d.t.f, d.play)).toMatchObject({ status: "ready" });
  expect(d.run(TO_SLACK).stderr).toBe("");
  expect(JSON.parse(d.read("draft.json"))).toEqual(SENDS);
  expect(errorOf(d.run(TEST_STEP)).code).toBe("test_writes_outside");
  expect([d.read("outside"), holders()]).toEqual(["", []]);
});

test("a test started while an edit is being sent waits, and starts nothing before the edit is in", () => {
  d = liveDraft({ update: another(TEST_STEP) });
  expect(d.run(TO_SLACK).stderr).toBe("");
  expect(errorOf(other())).toMatchObject({ code: "draft_busy", details: { retryable: true } });
  expect([d.read("outside"), d.read("sent-args"), holders()]).toEqual(["", "", []]);
});

test("every way gw changes a draft waits for a test, from another play or none; reads and unrelated drafts don't", () => {
  d = liveDraft();
  const { t, client, run } = d;
  const hold = holdDrafts(t.f, "acme", "test", null, 0);
  if ("busy" in hold) throw new Error("nothing else holds it");
  const quick = { draftWaitMs: 0 };
  const edits = [
    ["workflows", "nodes", "create", WF, "--input", "{}"], ["workflows", "nodes", "insert", WF, "--input", "{}"], ["workflows", "update", WF, "--name", "x"],
    ["workflows", "triggers", "create", WF, "--input", "{}"], ["workflows", "groups", "create", WF, "--node-ids", "look"], ["workflows", "graph", "format", WF],
    ["workflows", "set-outputs", WF, "--input", "{}"], ["workflows", "upsert-outputs", WF, "--input", "{}"],
    ["workflows", "test-data", "add", WF, "--rows", "[{}]"],
  ];
  // (`snapshots restore` and `groups delete` never run through gw: a person does those in Clay.)
  for (const args of edits) expect([args.slice(0, 3), errorOf(run(args, quick)).code]).toEqual([args.slice(0, 3), "draft_busy"]);
  // A person's confirmed actions: on this play's draft, and publishing a function that any draft may call.
  const person = { ...quick, stage: "human" as const, personConfirmed: true as const, acknowledgedUnowned: ["wf_function"] };
  for (const args of [["workflows", "nodes", "delete", WF, "look"], ["workflows", "groups", "publish-as-function", "wf_function", "grp_1"], ["workflows", "ensure-audience-writeback", "wf_function"]]) {
    expect([args.slice(0, 3), errorOf(run(args, person)).code]).toEqual([args.slice(0, 3), "draft_busy"]);
  }
  const reads = clayx(["workflows", "graph", "get", WF], { factory: t.f, client, stage: "human", mode: "live" });
  expect(reads.stderr).toBe("");
  // Once a test has read what it runs, only those stay held: a function this draft calls does, another play's draft doesn't.
  hold.narrow(["wf_function"]);
  const play = createPlay(t.f, "acme", "Another play", { id: "other" });
  addResource(t.f, client, { kind: "workflow", id: "wf_function", name: "Function", createdAt: new Date().toISOString(), stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  expect(errorOf(run(["workflows", "nodes", "update", "wf_function", "n", "--input", "{}"], { ...quick, play })).code).toBe("draft_busy");
  expect(run(TO_SLACK, quick).stderr).toBe("");
  hold.release();
});

test("two tests don't stop each other, two edits don't, and a wait ends as soon as the other is done", () => {
  d = liveDraft();
  const held = (use: "test" | "edit", ids: string[] | null, ms = 0) => holdDrafts(d!.t.f, "acme", use, ids, ms);
  const release = (x: ReturnType<typeof held>) => { if ("busy" in x) throw new Error("busy"); x.release(); return x.waited; };
  const [a, b] = [held("test", null), held("test", [WF])];
  expect("busy" in held("edit", [WF])).toBe(true);
  release(a);
  release(b);
  const [c, e] = [held("edit", [WF]), held("edit", [WF])];
  expect("busy" in held("test", null)).toBe(true);
  expect(release(held("edit", ["wf_b"]))).toBe(false);
  release(c);
  release(e);
  // Held by another process for a second: the edit waits it out.
  const child = Bun.spawn([process.execPath, "-e", `const { holdDrafts } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/draft-lock.ts"))}); const h = holdDrafts({ root: ${JSON.stringify(d.t.f.root)} }, "acme", "test", null, 0); console.log("held"); await Bun.sleep(1000); h.release();`], { stdout: "pipe" });
  while (!holders().length) Bun.sleepSync(20);
  expect(release(held("edit", [WF], 60_000))).toBe(true);
  child.kill();
});

/** Ends the time a call that was cut off gets to land, which is 30 seconds. */
const settle = () => {
  const dir = join(d!.t.f.root, ".greenware", "locks", "drafts", "acme");
  const [name] = readdirSync(dir);
  const held = JSON.parse(readFileSync(join(dir, name!), "utf8")) as { until: number };
  const left = held.until - uptime();
  expect(left > 20 && left <= 30).toBe(true);
  writeFileSync(join(dir, name!), JSON.stringify({ ...held, until: uptime() }));
};
const landed = () => { while (!existsSync(d!.at("landed"))) Bun.sleepSync(50); };
/** The edit reaches Clay a second after its `gw` is gone. */
const LATE = (then: string) => `( sleep 1; cp "$root/slack.json" "$root/draft.json"; touch "$root/landed" ) >/dev/null 2>&1 & ${then}`;

test("an edit that times out in gw and lands later: the next test waits for it, then judges the draft with it", () => {
  d = liveDraft({ update: LATE("sleep 30; exit 1") });
  const edit = d.run(TO_SLACK, { timeoutMs: 500 });
  expect([edit.exitCode, errorOf(edit)]).toMatchObject([EXIT_TIMEOUT, { code: "timeout", details: { retryable: false, hint: expect.stringMatching(/may have gone through, or may still .*Read the draft before you send it again.*workflows graph get/) } }]);
  expect(errorOf(d.run(TEST_STEP)).code).toBe("draft_busy");
  landed();
  settle();
  expect(errorOf(d.run(TEST_STEP)).code).toBe("test_writes_outside");
  expect([d.read("outside"), d.read("sent-args"), holders()]).toEqual(["", "", []]);
});

test("an edit that ends without a clear answer may still land: the next test waits for it, and the agent is told", () => {
  const network = '{"error":{"code":"network_error","message":"socket hang up","details":{"retryable":true,"requestId":"r1"}}}';
  for (const [exit, said] of [[5, network], [1, "Error: aborted"]] as const) {
    d = liveDraft({ update: LATE(`echo '${said}' >&2; exit ${exit}`) });
    const edit = d.run(TO_SLACK);
    expect(edit.exitCode).toBe(exit);
    expect(edit.stderr).toMatch(/the edit may have gone through, or may still .*Read the draft before you send it again/);
    if (exit === 5) expect(errorOf(edit)).toMatchObject({ code: "network_error", message: "socket hang up", details: { retryable: false, requestId: "r1" } });
    else expect(edit.stderr).toStartWith("Error: aborted\n");
    expect(errorOf(d.run(TEST_STEP)).code).toBe("draft_busy");
    landed();
    settle();
    expect(errorOf(d.run(TEST_STEP)).code).toBe("test_writes_outside");
    expect([d.read("outside"), d.read("sent-args"), holders()]).toEqual(["", "", []]);
    d.t.cleanup();
  }
  // Clay's clear no holds nothing: refused, not found, the draft has changed, or held for a person.
  const conflict = '{"error":{"code":"conflict","message":"The target changed or its conditional branch is already occupied"}}';
  for (const [exit, said] of [[2, network], [6, network], [1, conflict], [1, '{"error":{"code":"approval_required","message":"held","details":{"actionApprovalRequestId":"aar_1"}}}']] as const) {
    d = liveDraft({ update: `echo '${said}' >&2; exit ${exit}` });
    const edit = d.run(TO_SLACK);
    expect([edit.exitCode, edit.stderr.includes("may have gone through"), holders()]).toEqual([exit, false, []]);
    d.t.cleanup();
  }
  d = liveDraft();
});

test("an agent's command outlasts the hold of an edit without a clear answer, so the stage doesn't fail on it", () => {
  d = liveDraft({ update: `echo '{"error":{"code":"network_error","message":"socket hang up"}}' >&2; exit 5` });
  expect(d.run(TO_SLACK).exitCode).toBe(5);
  process.env.GW_STAGE = "build";
  try {
    const from = performance.now();
    expect(d.run(TEST_STEP, { draftWaitMs: undefined }).stderr).toBe("");
    expect(performance.now() - from).toBeGreaterThan(25_000);
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(d.read("sent-args")).not.toBe("");
});

test("an edit of an agent step waits for every test of the client: it can change the saved Claygent other drafts use", () => {
  d = liveDraft();
  const hold = holdDrafts(d.t.f, "acme", "test", ["wf_other", "c_shared"], 0);
  if ("busy" in hold) throw new Error("nothing else holds it");
  const update = (input: object | string) => d!.run(["workflows", "nodes", "update", WF, "look", "--input", typeof input === "string" ? input : JSON.stringify(input)], { draftWaitMs: 0 });
  writeFileSync(join(playDir(d.t.f, d.play), "agent.json"), JSON.stringify({ agentPrompt: "Post it to Slack" }));
  for (const input of [{ agentPrompt: "Post it" }, { agentName: "Poster" }, { agentClaygentId: "c_shared", name: "x" }, { nodeType: "agent" }, { outputSchema: {} }, { tools: [] }, { tools: [{ toolType: "mcp_server" }] }, { name: "x", mcpServers: ["slack"] }, "agent.json"]) {
    const r = update(input);
    expect([input, r.stderr ? errorOf(r).code : ""]).toEqual([input, "draft_busy"]);
  }
  expect(errorOf(d.run(["workflows", "nodes", "create", WF, "--input", JSON.stringify({ nodeType: "agent", name: "a" })], { draftWaitMs: 0 })).code).toBe("draft_busy");
  // Any other step belongs to this draft alone.
  for (const input of [{ name: "Look it up" }, { code: "return {}", outputSchema: {} }, { tools: [{ toolType: "clay_action", actionKey: "enrich-company", actionPackageId: "pkg_clay" }] }, { nodeType: "conditional", inputSchema: {} }]) expect([input, update(input).stderr]).toEqual([input, ""]);
  hold.release();
});

test("what could make something live on Audiences waits for a test that counted on nothing being live", () => {
  const save = { toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: {} };
  const list = (rows = "[]") => `echo '{"data":${rows}}'`;
  const row = list('[{"id":"wfts_1","origin":"csv","inputs":{"domain":"a.example"}}]');
  d = liveDraft({
    cases: `"workflows test-data run") cat "$root"/.greenware/locks/drafts/acme/*.json > "$root/held.json"; echo '{"runs":[{"rowId":"wfts_1","workflowRunId":"wfr_1"}]}';;\n"workflows test-data list"|"workflows test-data add") ${row};;\n"workflows triggers list") [ "$4" = "--scope" ] && echo '{"scope":"live","data":[]}' || ${list()};;\n"signals list "*|"sequences list "*|"ad-syncs list "*|"tables list "*) ${list()};;`,
  });
  writeFileSync(d.at("draft.json"), JSON.stringify({ ...HARMLESS, nodes: HARMLESS.nodes.map((n) => (n.id === "look" ? { ...n, tools: [save] } : n)) }));
  // A person's own row, added as `gw test-data add` does: Clay's label alone doesn't make a row real (ORCHID-739).
  expect(manageTestData(d.t.f, d.play, { operation: "add", rows: '[{"inputs":{"domain":"a.example"},"origin":"csv"}]', confirmed: false }).stderr).toBe("");
  expect(d.run(["workflows", "test-data", "run", WF, "--rows", "wfts_1"], { stage: "verify" }).stderr).toBe("");
  const held = (JSON.parse(d.read("held.json")) as { ids: string[] }).ids;
  const { t, client, run } = d;
  const person = { stage: "human" as const, personConfirmed: true as const, acknowledgedUnowned: ["sig_1"], draftWaitMs: 0 };
  const resume = () => run(["signals", "resume", "sig_1"], person);
  const hold = holdDrafts(t.f, "acme", "test", held, 0);
  if ("busy" in hold) throw new Error("nothing else holds it");
  expect(errorOf(resume()).code).toBe("draft_busy");
  // Pausing one is always safe, and a test that saves nothing to Audiences doesn't mind.
  expect(run(["signals", "pause", "sig_1"], person).stderr).toBe("");
  hold.narrow([WF]);
  expect(resume().stderr).toBe("");
  hold.release();
  expect(client.id).toBe("acme");
});

test("tests that follow each other without a gap don't keep an edit out", async () => {
  d = liveDraft();
  const lock = JSON.stringify(join(import.meta.dir, "../src/core/draft-lock.ts"));
  const loop = `const { holdDrafts } = await import(${lock}); for (;;) { const h = holdDrafts({ root: ${JSON.stringify(d.t.f.root)} }, "acme", "test", null, 20_000); if ("busy" in h) continue; Bun.sleepSync(400); h.release(); }`;
  const loops = [0, 1, 2].map(() => Bun.spawn([process.execPath, "-e", loop]));
  try {
    while (holders().length < 3) await Bun.sleep(20);
    const edit = holdDrafts(d.t.f, "acme", "edit", [WF], 5_000);
    expect("busy" in edit).toBe(false);
    if ("busy" in edit) return;
    await Bun.sleep(300);
    edit.release();
    // And the tests go on.
    await Bun.sleep(300);
    expect(holders().length).toBeGreaterThan(0);
  } finally {
    for (const p of loops) p.kill();
    await Promise.all(loops.map((p) => p.exited));
  }
});

test("one that only waits never keeps others out for long: what it waits for can take ten minutes", async () => {
  d = liveDraft();
  const long = holdDrafts(d.t.f, "acme", "test", ["wf_slow"], 0);
  const lock = JSON.stringify(join(import.meta.dir, "../src/core/draft-lock.ts"));
  const edit = Bun.spawn([process.execPath, "-e", `const { holdDrafts } = await import(${lock}); holdDrafts({ root: ${JSON.stringify(d.t.f.root)} }, "acme", "edit", null, 60_000);`]);
  try {
    while (holders().length < 2) await Bun.sleep(20);
    const next = holdDrafts(d.t.f, "acme", "test", null, 2_000);
    expect("busy" in next).toBe(false);
    if (!("busy" in next)) next.release();
  } finally {
    edit.kill();
    await edit.exited;
    if (!("busy" in long)) long.release();
  }
});

/** A waiter's file as another gw left it: `since` seconds ago it began to wait. */
const waiter = (name: string, use: string, since: number, more: object = {}) => {
  const dir = join(d!.t.f.root, ".greenware", "locks", "drafts", "acme");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ use, ids: [WF], pid: process.pid, host: hostName(), runId: name, startedAt: "2000-01-01T00:00:00Z", heartbeatAt: new Date().toISOString(), pidStart: procStartTime(process.pid), waiting: true, since: uptime() - since, ...more }));
};

test("one that has waited half a minute goes before every newcomer, however long that one waits; after three minutes it doesn't", () => {
  d = liveDraft();
  const test_ = (waitMs = 600) => holdDrafts(d!.t.f, "acme", "test", null, waitMs);
  const passes = (h: ReturnType<typeof test_>) => { if (!("busy" in h)) h.release(); return !("busy" in h); };
  // A short wait: the newcomer lets it go first for half of its own wait, then goes on.
  waiter("edit", "edit", 5);
  expect(passes(test_())).toBe(true);
  waiter("edit", "edit", 31);
  expect(passes(test_())).toBe(false);
  waiter("edit", "edit", 181);
  expect(passes(test_())).toBe(true);
  // It stops nobody on another draft.
  waiter("edit", "edit", 31);
  expect(passes(holdDrafts(d.t.f, "acme", "test", ["wf_other"], 0))).toBe(true);
});

test("one that gives up keeps its place, and the same command run again takes it back", () => {
  d = liveDraft();
  const { f } = d.t;
  const slow = holdDrafts(f, "acme", "test", [WF], 0);
  if ("busy" in slow) throw new Error("nothing else holds it");
  const edit = (who: string, waitMs = 5_000) => holdDrafts(f, "acme", "edit", [WF], waitMs, who);
  expect(edit("play a")).toMatchObject({ busy: { use: "test" } });
  const kept = () => holders().map((x) => JSON.parse(readFileSync(join(f.root, ".greenware", "locks", "drafts", "acme", x), "utf8"))).filter((h) => h.waiting);
  const [first] = kept();
  expect(kept()).toEqual([expect.objectContaining({ who: "play a", until: expect.any(Number) })]);
  // The same command again: one place, and it is as old as the first try. One that hardly waited keeps none.
  expect("busy" in edit("play a")).toBe(true);
  expect(kept().map((h) => [h.who, h.since, h.startedAt])).toEqual([["play a", first.since, first.startedAt]]);
  expect("busy" in edit("play b", 100)).toBe(true);
  expect(kept()).toHaveLength(1);
  slow.release();
  // Its place stands for nobody else, and is gone once it had its turn.
  const again = edit("play a");
  expect("busy" in again).toBe(false);
  if (!("busy" in again)) again.release();
  expect(holders()).toEqual([]);
});

test("a gw killed while Clay works on its edit: the next test waits for the edit too, and reads the draft again", () => {
  // The edit's gw is this script's parent.
  d = liveDraft({ update: LATE('kill -9 $PPID; exit 1') });
  const killed = spawnSync(process.execPath, [join(import.meta.dir, "helpers-second-call.ts"), d.t.f.root, JSON.stringify(TO_SLACK)], { env: { ...process.env } });
  expect([killed.signal, holders().length]).toEqual(["SIGKILL", 1]);
  expect(errorOf(d.run(TEST_STEP)).code).toBe("draft_busy");
  landed();
  settle();
  expect(errorOf(d.run(TEST_STEP)).code).toBe("test_writes_outside");
  expect([d.read("outside"), d.read("sent-args"), holders()]).toEqual(["", "", []]);
});

test("a computer that slept or a clock that was set neither ends a hold nor makes one wait for hours", () => {
  d = liveDraft();
  const dir = join(d.t.f.root, ".greenware", "locks", "drafts", "acme");
  mkdirSync(dir, { recursive: true });
  // This process, alive. Off Linux the boot is worked out from the clock, so it reads differently once the clock moved.
  const old = "2026-01-01T00:00:00.000Z";
  const me = { use: "test", ids: null, pid: process.pid, host: hostName(), runId: "me", startedAt: old, heartbeatAt: old, bootId: "boot-1", pidStart: procStartTime(process.pid) };
  writeFileSync(join(dir, "me.json"), JSON.stringify(me));
  const now = Date.now;
  try {
    for (const jump of [0, 86_400_000, -86_400_000]) {
      let calls = 0;
      Date.now = () => now() + (++calls > 1 ? jump : 0);
      const from = performance.now();
      expect([jump, "busy" in holdDrafts(d.t.f, "acme", "edit", null, 200)]).toEqual([jump, true]);
      expect(performance.now() - from).toBeLessThan(10_000);
    }
    // Nor does it end or stretch the time a cut-off call gets to land.
    writeFileSync(join(dir, "me.json"), JSON.stringify({ ...me, until: uptime() + 30 }));
    for (const jump of [-500, -86_400_000, 86_400_000]) {
      Date.now = () => now() + jump;
      expect([jump, "busy" in holdDrafts(d.t.f, "acme", "edit", null, 0)]).toEqual([jump, true]);
    }
    const hold = holdDrafts(d.t.f, "acme", "edit", ["wf_cut"], 0);
    expect("busy" in hold).toBe(true);
  } finally {
    Date.now = now;
  }
  rmSync(join(dir, "me.json"));
  const cut = holdDrafts(d.t.f, "acme", "edit", ["wf_cut"], 0);
  if ("busy" in cut) throw new Error("nothing else holds it");
  cut.release(true);
  Date.now = () => now() - 500;
  try {
    expect("busy" in holdDrafts(d.t.f, "acme", "test", null, 0)).toBe(true);
  } finally {
    Date.now = now;
  }
  settle();
  // The same process number, for a program that started at another time, holds nothing. Nor does a time to land
  // from before the machine was started again.
  for (const gone of [{ ...me, pidStart: "1" }, { ...me, until: uptime() + 3_600 }]) {
    writeFileSync(join(dir, "me.json"), JSON.stringify(gone));
    const got = holdDrafts(d.t.f, "acme", "edit", null, 0);
    expect("busy" in got).toBe(false);
    if (!("busy" in got)) got.release();
    expect(holders()).toEqual([]);
  }
});

test("a holder that was killed before it sent anything never blocks anyone, and its file is cleared", () => {
  d = liveDraft();
  const file = JSON.stringify(join(import.meta.dir, "../src/core/draft-lock.ts"));
  const killed = spawnSync(process.execPath, ["-e", `const { holdDrafts } = await import(${file}); holdDrafts({ root: ${JSON.stringify(d.t.f.root)} }, "acme", "test", null, 0); process.kill(process.pid, "SIGKILL");`]);
  expect([killed.signal, holders().length]).toEqual(["SIGKILL", 1]);
  expect(d.run(TO_SLACK, { draftWaitMs: 0 }).stderr).toBe("");
  expect(holders()).toEqual([]);
  // One from another machine is aged instead, and a file that isn't a holder's is nobody's.
  const dir = join(d.t.f.root, ".greenware", "locks", "drafts", "acme");
  mkdirSync(dir, { recursive: true });
  const far = (heartbeatAt: string) => JSON.stringify({ use: "test", ids: null, pid: 1, host: `not-${hostName()}`, runId: "r", startedAt: heartbeatAt, heartbeatAt });
  writeFileSync(join(dir, "far.json"), far(new Date().toISOString()));
  writeFileSync(join(dir, "junk.json"), "{");
  expect(errorOf(d.run(TO_SLACK, { draftWaitMs: 0 })).code).toBe("draft_busy");
  writeFileSync(join(dir, "far.json"), far("2026-01-01T00:00:00.000Z"));
  expect(d.run(TO_SLACK, { draftWaitMs: 0 }).stderr).toBe("");
  expect(holders()).toEqual([]);
});
