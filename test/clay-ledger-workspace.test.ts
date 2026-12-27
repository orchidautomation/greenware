import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { interruptedCallsCheck, sharedWorkspaceCheck } from "../src/cli/doctor.ts";
import { interruptedClayCalls, interruptedWarning, showJson } from "../src/cli/views.ts";
import { clayx, EXIT_WORKSPACE, reconcilePending } from "../src/clay/clayx.ts";
import { RECORDS } from "../src/clay/twin-records.ts";
import { addResource, loadResources } from "../src/clay/resources.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { addClient, clayConfigHome, clientDir, loadClient } from "../src/core/factory.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { bootId, hostName, procStartTime } from "../src/core/lease.ts";
import { pinWorkspace } from "../src/core/onboard.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { callRecord, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses.
setDefaultTimeout(30_000);

let t: TempFactory;
const originalBin = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (originalBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = originalBin;
});

const ledgerFile = () => join(clientDir(t.f, "acme"), "ledger.jsonl");
const lines = () => (existsSync(ledgerFile()) ? readFileSync(ledgerFile(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const build = (id = "p1") => ({ factory: t.f, client: loadClient(t.f, "acme"), stage: "build" as const, play: createPlay(t.f, "acme", "ledger play", { id }), mode: "twin" as const });

/** A pid that belonged to a process and no longer does. */
function deadPid(): number {
  const p = Bun.spawnSync(["true"]);
  return p.pid;
}

// ORCHID-239: a killed `gw clay` must leave a record, because Clay may already have done the work.
test("a Clay call killed mid-call leaves a started line that every reader reports as interrupted", async () => {
  t = tempFactory();
  createPlay(t.f, "acme", "ledger play", { id: "p1" });
  injectFault(t.f.root, { command: "workflows create", kind: "delay", delayMs: 20_000 });
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "twin-workers", "clay-call.ts"), t.f.root, "p1", "workflows", "create", "--name", "Killed mid-call"], { stdout: "pipe", stderr: "inherit" });
  // The started line is written before the twin is called; wait for it, then kill the process mid-delay.
  const until = Date.now() + 15_000;
  while (!lines().some((e) => e.phase === "started") && Date.now() < until) await Bun.sleep(50);
  expect(readLedger(t.f, "acme").inFlight).toHaveLength(1); // still running: not yet reported as interrupted
  proc.kill("SIGKILL");
  await proc.exited;

  const started = lines().filter((e) => e.phase === "started");
  expect(started).toHaveLength(1);
  expect(started[0]).toMatchObject({ play: "acme/p1", stage: "build", mode: "twin", class: "build", args: ["workflows", "create", "--name", "Killed mid-call"], host: hostName() });
  expect(lines().filter((e) => e.phase !== "started")).toEqual([]); // no answer was ever written

  const ledger = readLedger(t.f, "acme");
  expect(ledger.interrupted.map((s) => s.callId)).toEqual([started[0].callId]);
  expect(ledger.inFlight).toEqual([]);
  expect(ledger.calls).toEqual([]);
  // gw show (and --json) and gw doctor say so; neither treats it as a success.
  const play = loadPlay(t.f, { client: "acme", id: "p1" });
  expect(showJson(t.f, play).interruptedClayCalls).toEqual([expect.objectContaining({ callId: started[0].callId, stage: "build", class: "build" })]);
  const warning = interruptedWarning("acme", interruptedClayCalls(t.f, play));
  expect(warning).toContain("1 Clay call started and never answered, so Clay may have done the work and spent credits");
  expect(warning).toContain(`(call ${started[0].callId})`);
  expect(warning).toContain(`gw client resolve-call acme ${started[0].callId} "<happened or did-not-happen>"`);
  // An agent explaining a gate reads gate.warnings, so it is there too (ORCHID-764).
  expect(showJson(t.f, { ...play, stage: "gate_a", status: "gate" }).gate!.warnings).toContain(warning!);
  const check = interruptedCallsCheck(t.f, "acme");
  expect(check).toMatchObject({ ok: null, detail: expect.stringContaining("acme/p1 build: clay workflows create --name Killed mid-call") });
  expect(check?.fix).toContain(`gw client resolve-call acme ${started[0].callId} "<happened or did-not-happen>"`);

  // ORCHID-450: a person checks Clay and answers once; every reader then stops reporting it, and the old line is untouched.
  const before = readFileSync(ledgerFile(), "utf8");
  const r = resolveInterruptedCall(t.f, "acme", started[0].callId, "happened", { by: "pat" });
  const after = readFileSync(ledgerFile(), "utf8");
  expect(after.startsWith(before)).toBe(true);
  const added = after.slice(before.length).trim().split("\n");
  expect(added).toHaveLength(1);
  expect(JSON.parse(added[0]!)).toEqual({ phase: "resolved", callId: started[0].callId, ts: r.resolution.ts, outcome: "happened", by: "pat" });
  expect(Math.abs(Date.parse(r.resolution.ts) - Date.now())).toBeLessThan(60_000);
  const resolved = readLedger(t.f, "acme");
  expect(resolved.interrupted).toEqual([]);
  expect(resolved.resolved.map((c) => [c.callId, c.resolution.outcome])).toEqual([[started[0].callId, "happened"]]);
  expect(resolved.calls).toEqual([]); // an answer from a person is never a call record: no Verify evidence, no Build read-back
  expect(showJson(t.f, play).interruptedClayCalls).toEqual([]);
  expect(interruptedWarning("acme", interruptedClayCalls(t.f, play))).toBeNull();
  expect(interruptedCallsCheck(t.f, "acme")).toBeNull();
});

/** A started line whose process is gone, so the call reads as interrupted. */
const deadStart = (callId: string, extra: Record<string, unknown> = {}) =>
  appendFileSync(ledgerFile(), `${JSON.stringify({ phase: "started", callId, ts: "2026-12-06T00:00:00.000Z", play: "acme/p1", stage: "build", mode: "twin", args: ["workflows", "create", "--name", callId], class: "build", pid: deadPid(), host: hostName(), deadline: "2026-12-06T00:01:00.000Z", ...extra })}\n`);
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

test("resolving one of two interrupted calls leaves the other reported, and the doctor counts one", () => {
  t = tempFactory();
  deadStart(A);
  deadStart(B);
  resolveInterruptedCall(t.f, "acme", A, "did-not-happen", { by: "pat", note: "  nothing in Clay  " });
  const ledger = readLedger(t.f, "acme");
  expect(ledger.interrupted.map((c) => c.callId)).toEqual([B]);
  expect(ledger.resolved[0]!.resolution).toMatchObject({ outcome: "did-not-happen", by: "pat", note: "nothing in Clay" });
  expect(interruptedCallsCheck(t.f, "acme")?.detail).toContain("1 Clay call started");
});

test("resolve refuses an id the ledger never started, an answered call, a running call and a second answer, and writes nothing", () => {
  t = tempFactory();
  expect(clayx(["workflows", "create", "--name", "Answered"], build()).exitCode).toBe(0);
  const answered = lines().find((e) => e.phase === "started").callId;
  const me = { host: hostName(), bootId: bootId(), start: procStartTime(process.pid) };
  deadStart("live", { ...me, pid: process.pid, deadline: new Date(Date.now() + 600_000).toISOString() });
  deadStart(A);
  const bytes = readFileSync(ledgerFile(), "utf8");
  const refuse = (id: string, message: string) => {
    expect(() => resolveInterruptedCall(t.f, "acme", id, "happened", { by: "pat" })).toThrow(message);
    expect(readFileSync(ledgerFile(), "utf8")).toBe(bytes);
  };
  refuse(B, `No call ${B}`);
  refuse("nope", "No call nope");
  refuse(answered, "has an answer from Clay");
  refuse("live", "still running");
  resolveInterruptedCall(t.f, "acme", A, "happened", { by: "pat" });
  expect(() => resolveInterruptedCall(t.f, "acme", A, "did-not-happen", { by: "sam" })).toThrow(/already recorded as happened by pat at /);
  expect(lines().filter((e) => e.phase === "resolved")).toHaveLength(1);
});

test("a call that timed out can be answered too, once, and one Clay refused can't", () => {
  t = tempFactory();
  injectFault(t.f.root, { command: "workflows create", kind: "timeout", commit: false });
  expect(clayx(["workflows", "create", "--name", "Lost"], build()).exitCode).toBe(81);
  const timedOut = lines().find((e) => e.exitCode === 81);
  expect(timedOut).toMatchObject({ unanswered: true });
  resolveInterruptedCall(t.f, "acme", timedOut.callId, "did-not-happen", { by: "pat" });
  expect(readLedger(t.f, "acme").calls.find((c) => c.callId === timedOut.callId)!.resolution).toMatchObject({ outcome: "did-not-happen", by: "pat" });
  expect(() => resolveInterruptedCall(t.f, "acme", timedOut.callId, "happened", { by: "sam" })).toThrow(/already recorded as did-not-happen by pat/);
  appendFileSync(ledgerFile(), `${JSON.stringify({ ...timedOut, callId: B, exitCode: 2, unanswered: undefined })}\n`);
  expect(() => resolveInterruptedCall(t.f, "acme", B, "did-not-happen", { by: "pat" })).toThrow("has an answer from Clay");
});

test("a resolution line never hides a call still running or answered, and the first valid answer wins", () => {
  t = tempFactory();
  const me = { host: hostName(), bootId: bootId(), start: procStartTime(process.pid) };
  deadStart("live", { ...me, pid: process.pid, deadline: new Date(Date.now() + 600_000).toISOString() });
  const resolution = (callId: string, outcome: string, by = "pat") => appendFileSync(ledgerFile(), `${JSON.stringify({ phase: "resolved", callId, ts: "2026-12-07T00:00:00.000Z", outcome, by })}\n`);
  resolution("live", "happened");
  deadStart(A);
  resolution(A, "did-not-happen", "first");
  resolution(A, "happened", "second");
  const ledger = readLedger(t.f, "acme");
  expect(ledger.inFlight.map((c) => c.callId)).toEqual(["live"]);
  expect(ledger.resolved.map((c) => [c.callId, c.resolution.by, c.resolution.outcome])).toEqual([[A, "first", "did-not-happen"]]);
});

test("a malformed resolved line is skipped, and the call stays interrupted", () => {
  t = tempFactory();
  deadStart(A);
  appendFileSync(ledgerFile(), `${JSON.stringify({ phase: "resolved", callId: A, outcome: "maybe", by: "pat", ts: "2026-12-07T00:00:00.000Z" })}\n`);
  appendFileSync(ledgerFile(), `${JSON.stringify({ phase: "resolved", callId: A, outcome: "happened", ts: "2026-12-07T00:00:00.000Z" })}\n`); // no "by"
  appendFileSync(ledgerFile(), `{"phase":"resolved","callId":"${A}","outc`); // torn
  const ledger = readLedger(t.f, "acme");
  expect(ledger.interrupted.map((c) => c.callId)).toEqual([A]);
  expect(ledger.resolved).toEqual([]);
  expect(ledger.calls).toEqual([]);
});

test("a resolution line carries no play, stage or mode, so an older gw's call filters drop it; the test helper doesn't count it as a call", () => {
  t = tempFactory();
  deadStart(A);
  resolveInterruptedCall(t.f, "acme", A, "happened", { by: "pat" });
  const line = lines().at(-1);
  for (const key of ["play", "stage", "mode", "exitCode", "args"]) expect(line).not.toHaveProperty(key);
  expect(callRecord(JSON.stringify(line))).toBe(false);
});

test("gw client resolve-call records the OS user, prints the call and refuses what it must", () => {
  t = tempFactory();
  deadStart(A);
  const gw = (env: Record<string, string>, ...args: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { env: { ...process.env, GW_STAGE: "", GW_STAGE_PROOF: "", GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...env } });
  const bytes = () => readFileSync(ledgerFile(), "utf8");
  const untouched = bytes();
  // Bad outcome, oversized or multi-line note, and a stage agent: usage errors (exit 2), nothing written.
  for (const args of [["maybe"], ["happened", "--note", "x".repeat(501)], ["happened", "--note", "two\nlines"]]) {
    const r = gw({}, "client", "resolve-call", "acme", A, ...args);
    expect(r.exitCode).toBe(2);
    expect(bytes()).toBe(untouched);
  }
  const inStage = gw({ GW_STAGE: "build" }, "client", "resolve-call", "acme", A, "happened");
  expect(inStage.exitCode).toBe(2);
  expect(inStage.stderr.toString()).toContain("is for a person");
  expect(bytes()).toBe(untouched);
  // An unknown call is a refusal (exit 1).
  expect(gw({}, "client", "resolve-call", "acme", B, "happened").exitCode).toBe(1);
  expect(bytes()).toBe(untouched);

  const ok = gw({}, "client", "resolve-call", "acme", A, "did-not-happen", "--note", "no workflow in Clay", "--json");
  expect(ok.exitCode).toBe(0);
  const out = JSON.parse(ok.stdout.toString());
  expect(out).toMatchObject({ command: "client resolve-call", client: "acme", callId: A, resolution: { outcome: "did-not-happen", by: userInfo().username, note: "no workflow in Clay" }, call: { stage: "build", play: "acme/p1" } });
  expect(readLedger(t.f, "acme").interrupted).toEqual([]);
  // The same answer again succeeds and adds nothing; another one is refused.
  const answered = bytes();
  const same = gw({}, "client", "resolve-call", "acme", A, "did-not-happen");
  expect([same.exitCode, same.stdout.toString()]).toEqual([0, expect.stringContaining(`call ${A} was already recorded as did-not-happen`)]);
  expect(bytes()).toBe(answered);
  const again = gw({}, "client", "resolve-call", "acme", A, "happened");
  expect(again.exitCode).toBe(1);
  expect(again.stderr.toString()).toContain("already recorded as did-not-happen");
});

test("a finished call has a started line and an answer with the same callId; reads and help get no started line", () => {
  t = tempFactory();
  const o = build();
  expect(clayx(["workflows", "create", "--name", "Answered"], o).exitCode).toBe(0);
  expect(clayx(["workflows", "list"], o).exitCode).toBe(0);
  expect(clayx(["workflows", "create", "--help"], o).exitCode).toBe(0);
  const all = lines();
  const started = all.filter((e) => e.phase === "started");
  expect(started).toHaveLength(1);
  const answer = all.find((e) => e.phase === undefined && e.callId === started[0].callId);
  expect(answer).toMatchObject({ args: ["workflows", "create", "--name", "Answered"], exitCode: 0 });
  expect(all.indexOf(started[0])).toBeLessThan(all.indexOf(answer));
  const ledger = readLedger(t.f, "acme");
  expect(ledger.interrupted).toEqual([]);
  expect(ledger.calls).toHaveLength(3);
  expect(interruptedCallsCheck(t.f, "acme")).toBeNull();
});

test("a call clayx refuses never reaches Clay and writes no started line", () => {
  t = tempFactory();
  const o = { ...build(), stage: "plan" as const };
  expect(clayx(["workflows", "create", "--name", "Refused"], o).exitCode).toBe(77);
  expect(lines().filter((e) => e.phase === "started")).toEqual([]);
});

test("test rows are redacted in the started line just as in the answer", () => {
  t = tempFactory();
  const o = build();
  const wf = (clayx(["workflows", "create", "--name", "Rows"], o).json as { id: string }).id;
  clayx(["workflows", "test-data", "add", wf, "--rows", '[{"email":"a@b.example"}]'], o);
  const adds = lines().filter((e) => e.args?.[2] === "add");
  expect(adds.length).toBe(2);
  for (const e of adds) expect(e.args).toEqual(["workflows", "test-data", "add", wf, "--rows", "[test rows]"]);
});

test("a ledger written before write-ahead still reads: no callId is a finished call; a torn last line is skipped", () => {
  t = tempFactory();
  const old = [
    { ts: "2026-11-01T00:00:00.000Z", play: "acme/p1", stage: "build", mode: "twin", args: ["workflows", "create", "--name", "x"], class: "build", exitCode: 0, denied: null },
    { ts: "2026-11-01T00:00:01.000Z", play: "acme/p1", stage: "build", mode: "twin", args: ["workflows", "list"], class: "read", exitCode: 0, denied: null },
  ];
  writeFileSync(ledgerFile(), `${old.map((e) => JSON.stringify(e)).join("\n")}\n{"ts":"2026-11-01T00:00:02`);
  const ledger = readLedger(t.f, "acme");
  expect(ledger.calls).toEqual(old);
  expect(ledger.interrupted).toEqual([]);
});

test("a started line is in flight while its process runs and before its deadline; interrupted when the process is gone or time is up", () => {
  t = tempFactory();
  const me = { host: hostName(), bootId: bootId(), start: procStartTime(process.pid) };
  const start = (callId: string, pid: number, deadline: string, who: Record<string, unknown> = me) =>
    appendFileSync(ledgerFile(), `${JSON.stringify({ phase: "started", callId, ts: "2026-12-06T00:00:00.000Z", play: "acme/p1", stage: "verify", mode: "twin", args: ["workflows", "test-data", "run"], class: "spend", pid, ...who, deadline })}\n`);
  const future = new Date(Date.now() + 600_000).toISOString();
  const past = "2026-12-06T00:01:00.000Z";
  start("live", process.pid, future);
  start("dead", deadPid(), future);
  start("late", process.pid, past);
  // A killed gw whose pid now belongs to another live process (here, this one): not the same process.
  start("recycled", process.pid, future, { ...me, start: "another-process" });
  // Another machine sharing the factory: its process can't be seen from here, so its deadline decides.
  start("elsewhere", 4242, future, { host: "other-host", bootId: "b", start: "1" });
  start("elsewhere-late", 4242, past, { host: "other-host", bootId: "b", start: "1" });
  const ledger = readLedger(t.f, "acme");
  expect(ledger.inFlight.map((s) => s.callId)).toEqual(["live", "elsewhere"]);
  expect(ledger.interrupted.map((s) => s.callId)).toEqual(["dead", "late", "recycled", "elsewhere-late"]);
});

// ORCHID-243: one Clay workspace belongs to one client.
test("pinning a workspace another client already pins is refused, naming that client", () => {
  t = tempFactory();
  const acme = loadClient(t.f, "acme");
  clayx(["whoami"], { factory: t.f, client: acme, stage: "human", mode: "twin" }); // acme's login is ws_demo
  // A copied client folder: its own id, acme's login, no pin yet.
  addClient(t.f, { id: "acme-copy", name: "Acme copy", clayConfigHome: clayConfigHome(t.f, acme) });
  expect(() => pinWorkspace(t.f, "acme-copy")).toThrow("Clay workspace ws_demo is already pinned to client acme; one workspace belongs to one client, so acme-copy can't use it");
  expect(loadClient(t.f, "acme-copy").clayWorkspaceId).toBeNull();
  // A client on its own login gets its own twin workspace and pins it.
  addClient(t.f, { id: "beta", name: "Beta" });
  expect(pinWorkspace(t.f, "beta").workspace.id).toBe("ws_demo2");
});

test("two clients pinned to one workspace: every Clay call for either is refused and doctor fails; distinct workspaces are unaffected", () => {
  t = tempFactory();
  addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
  expect(clayx(["workflows", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" }).exitCode).toBe(0);
  expect(sharedWorkspaceCheck(t.f, "acme")).toBeNull();
  expect(sharedWorkspaceCheck(t.f, "beta")).toBeNull();

  // A hand-edited client.yaml pins beta to acme's workspace.
  const yaml = join(clientDir(t.f, "beta"), "client.yaml");
  writeFileSync(yaml, readFileSync(yaml, "utf8").replace("ws_demo2", "ws_demo"));
  for (const id of ["acme", "beta"]) {
    const other = id === "acme" ? "beta" : "acme";
    const o = { ...build(`${id}-play`), client: loadClient(t.f, id), play: createPlay(t.f, id, "shared", { id: `${id}-shared` }) };
    for (const args of [["workflows", "list"], ["workflows", "create", "--name", "Wrong workspace"]]) {
      const r = clayx(args, o);
      expect(r.exitCode).toBe(EXIT_WORKSPACE);
      expect(JSON.parse(r.stderr).error).toMatchObject({ code: "workspace_shared", details: { clients: [other], retryable: false } });
    }
    // The play's files go to git: they don't say which other client it is.
    const events = readFileSync(join(playDir(t.f, o.play), "events.jsonl"), "utf8");
    expect(events).toContain("already pinned to another client (gw doctor names it)");
    expect(events).not.toContain(other);
    expect(clayx(["workflows", "list", "--help"], o).stderr).not.toContain("workspace_shared"); // help changes nothing
    expect(sharedWorkspaceCheck(t.f, id)).toMatchObject({ ok: false, detail: expect.stringContaining(`also pinned to client ${other}`) });
  }
  expect(lines().filter((e) => e.phase === "started")).toEqual([]); // refused before Clay: nothing started
});

test("gw client add --workspace-id refuses a workspace another client pins and adds nothing", () => {
  t = tempFactory();
  const gw = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
  const shared = gw("client", "add", "beta", "--workspace-id", "ws_demo");
  expect(shared.exitCode).not.toBe(0);
  expect(shared.stderr.toString()).toContain("Clay workspace ws_demo is already pinned to client acme; one workspace belongs to one client");
  expect(existsSync(join(t.f.root, "clients", "beta"))).toBe(false);
  expect(gw("client", "add", "beta", "--workspace-id", "ws_demo2").exitCode).toBe(0);
});

// ORCHID-451: reconcilePending is a second path into Clay, so it obeys the same one-client-one-workspace rule.
/** acme on ws_demo, beta on its own ws_demo2, a pending workflow "probe" on beta; `share` hand-edits beta onto ws_demo. */
function pendingOnBeta(share: boolean) {
  t = tempFactory();
  addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
  if (share) {
    const yaml = join(clientDir(t.f, "beta"), "client.yaml");
    writeFileSync(yaml, readFileSync(yaml, "utf8").replace("ws_demo2", "ws_demo"));
  }
  const beta = loadClient(t.f, "beta");
  const play = createPlay(t.f, "beta", "shared", { id: "beta-shared" });
  const pending = { kind: "workflow" as const, id: "pending:workflow:probe", name: "probe", pending: true as const, play: refString(play), stage: "build" as const, createdAt: "2026-01-01", mode: "twin" as const };
  addResource(t.f, beta, pending);
  return { beta, play, pending, o: { factory: t.f, client: beta, stage: "human" as const, play, mode: "twin" as const } };
}

test("reconcilePending refuses a client whose workspace another client pins, reads nothing and keeps the pending entry", () => {
  const { beta, play, pending, o } = pendingOnBeta(true);
  const before = loadResources(t.f, beta);
  const r = reconcilePending(o, pending);
  expect(r.state).toBe("refused");
  if (r.state !== "refused") return;
  expect(r.result.exitCode).toBe(EXIT_WORKSPACE);
  expect(JSON.parse(r.result.stderr).error).toMatchObject({ code: "workspace_shared", details: { clients: ["acme"], retryable: false } });
  expect(loadResources(t.f, beta)).toEqual(before);
  expect(readEvents(t.f, play).some((e) => e.type === "note" && (e.data as { adopted?: unknown }).adopted)).toBe(false);
});

test("reconcilePending with distinct workspaces still settles the entry", () => {
  const { beta, pending, o } = pendingOnBeta(false);
  expect(reconcilePending(o, pending).state).toBe("gone"); // the twin has no workflow "probe": Clay never made it
  expect(loadResources(t.f, beta)).toEqual([]);
});

test("a create that would reconcile a pending entry on a shared workspace is refused with workspace_shared, not pending_create_unresolved", () => {
  const { beta, play } = pendingOnBeta(true);
  const r = clayx(["workflows", "create", "--name", "probe"], { factory: t.f, client: beta, stage: "build", play, mode: "twin" });
  expect(r.exitCode).toBe(EXIT_WORKSPACE);
  expect(JSON.parse(r.stderr).error.code).toBe("workspace_shared");
  expect(loadResources(t.f, beta)).toMatchObject([{ id: "pending:workflow:probe", pending: true }]);
});

test("a client sharing a pinned workspace can't resolve an approval: refused with workspace_shared before whoami or approvals get", () => {
  const { beta, play } = pendingOnBeta(true);
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"approvals get") echo '{"id":"aar_x","status":"pending"}';;`);
  const r = clayx(["approvals", "approve", "aar_x"], { factory: t.f, client: beta, stage: "build", play, mode: "live" });
  expect(r.exitCode).toBe(EXIT_WORKSPACE);
  expect(JSON.parse(r.stderr).error).toMatchObject({ code: "workspace_shared", details: { clients: ["acme"], retryable: false } });
  expect(existsSync(join(t.f.root, "clay-calls.txt"))).toBe(false);
});

/** Every leaf value of a ledger line; a string that parses as JSON (a `--rows` payload) is walked too. */
function leaves(value: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(value)) for (const v of value) leaves(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) leaves(v, out);
  else {
    out.push(value);
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === "object") leaves(parsed, out);
      } catch { /* not JSON */ }
    }
  }
  return out;
}

// ORCHID-452: the ledger is safe to share for audits. It records what was done, not which client records a test touched.
test("a twin Verify run leaves no client record id or row content in the ledger", async () => {
  t = tempFactory();
  const scripted = new ScriptedRunner("lookalikes");
  let addedRowId = "";
  // Verify adds test rows (a record id and an inputs row) before the scripted Verify runs its own test-data run.
  const runner: Runner = {
    name: "scripted+test-data-add",
    runStage: async (ctx) => {
      if (ctx.stage === "verify") {
        const workflowId = (JSON.parse(readFileSync(join(ctx.dir, "snapshot.json"), "utf8")) as { workflowId: string }).workflowId;
        const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify" as const, play: { client: "acme", id: ctx.play.id }, mode: "twin" as const };
        expect(clayx(["workflows", "test-data", "seed", workflowId], o).exitCode).toBe(0);
        const rows = JSON.stringify([{ recordId: 101 }, { inputs: { org_name: "Northwind", domain: "northwind.example" } }]);
        const added = clayx(["workflows", "test-data", "add", workflowId, "--rows", rows], o);
        expect(added.exitCode).toBe(0);
        addedRowId = (JSON.parse(added.stdout) as { data: { id: string }[] }).data[0]!.id;
      }
      return scripted.runStage(ctx);
    },
  };
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  expect(addedRowId).toMatch(/^wfts_/);
  expect(manageTestData(t.f, ref, { operation: "delete", rows: addedRowId, confirmed: true }).exitCode).toBe(0);

  // Coverage guard: the add, run and delete lines are all in the ledger, so a pass isn't vacuous.
  const calls = lines().filter((l) => l.phase !== "started");
  const op = (path: string) => calls.filter((l) => (l.args as string[]).slice(0, 3).join(" ") === `workflows test-data ${path}`);
  expect(op("add").length).toBeGreaterThan(0);
  expect(op("run").some((l) => (l.testRuns?.length ?? 0) > 0)).toBe(true);
  expect(op("delete").length).toBeGreaterThan(0);

  // Expected values come from the fixture's record table, not from clayx.
  const records = [...RECORDS.companies, ...RECORDS.people];
  const ids = new Set(records.flatMap((r) => [r.id, String(r.id)]));
  const found = lines().flatMap((l) => leaves(l)).filter((v) => (typeof v === "number" || typeof v === "string") && ids.has(v as never));
  expect(found).toEqual([]);
  const text = readFileSync(ledgerFile(), "utf8").toLowerCase();
  const contents = RECORDS.companies.flatMap((r) => [r.fields.org_name, r.fields.domain]).map((v) => String(v).toLowerCase());
  expect(contents.filter((v) => text.includes(v))).toEqual([]);
});
