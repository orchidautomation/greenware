import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_DENIED, EXIT_TIMEOUT } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { holdDrafts } from "../src/core/draft-lock.ts";
import { hostName, procStartTime } from "../src/core/lease.ts";
import { createPlay, loadPlay, refString } from "../src/core/play.ts";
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
  const held = JSON.parse(readFileSync(join(dir, name!), "utf8")) as { until: string };
  const left = Date.parse(held.until) - Date.now();
  expect(left > 20_000 && left <= 30_000).toBe(true);
  writeFileSync(join(dir, name!), JSON.stringify({ ...held, until: new Date().toISOString() }));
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
  } finally {
    Date.now = now;
  }
  // The same process number, for a program that started at another time, holds nothing. Nor does a time to land that a
  // clock set back would stretch.
  for (const gone of [{ ...me, pidStart: "1" }, { ...me, until: new Date(Date.now() + 3_600_000).toISOString() }]) {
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
