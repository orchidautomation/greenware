/**
 * A forced stop of a run that was in the middle of a Clay change (ORCHID-761): the stage would start over and send it
 * again, so nothing goes on until a person has looked in Clay, whichever way they try.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stopPlay, resetForRetry } from "../src/core/engine.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { listInbox } from "../src/core/inbox.ts";
import { hostName, inspectRun } from "../src/core/lease.ts";
import { ledgerPath, resolveInterruptedCall } from "../src/core/ledger.ts";
import { markLedger } from "../src/core/ledger-mark.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, savePlay } from "../src/core/play.ts";
import { survey } from "../src/core/resume.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { spawnDriver, until } from "./run-helpers.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const P: PlayRef = { client: "acme", id: "p1" };
const RECORD = 'gw client resolve-call acme call-1 "<happened or did-not-happen>"';
const LOOK = `\`clay workflows create\` may or may not have reached Clay, so nothing is sent again by itself. Look in Clay, record what you find (${RECORD}), then gw retry acme/p1`;
let t: TempFactory;
const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
  t?.cleanup();
});

function gw(...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", GW_SILENT_LOOK_MS: "200" };
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const gone = () => Bun.spawnSync(["true"]).pid;
/** The line a Clay change writes before it is sent; its answer never came. */
function sent(pid: number, over: object = {}): void {
  mkdirSync(dirname(ledgerPath(t.f, "acme")), { recursive: true });
  appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ phase: "started", callId: "call-1", ts: new Date().toISOString(), play: "acme/p1", stage: "build", mode: "twin", args: ["workflows", "create", "--name", "x"], class: "build", pid, host: hostName(), deadline: new Date(Date.now() + 60_000).toISOString(), ...over })}\n`);
}
const newPlay = () => createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p1" });
/** Build, past Gate A, `running` under a process that is gone. */
function midBuild(): PlayState {
  newPlay();
  return savePlay(t.f, { ...loadPlay(t.f, P), stage: "build", status: "running", attempts: [{ stage: "build", attempt: 1, startedAt: new Date().toISOString(), ledger: markLedger(t.f, "acme"), errors: [], runner: "scripted", runId: "r-old", owner: { pid: gone(), host: hostName() } }] } as PlayState);
}
const as = () => {
  const { status, stage, attempts } = loadPlay(t.f, P);
  return { status, stage, attempts: attempts.length };
};

test("gw stop --force on a run in the middle of a Clay change says to look in Clay, and gw retry, gw run and gw resume start nothing until it is recorded", async () => {
  t = tempFactory();
  newPlay();
  const driver = spawnDriver(t.f.root, "p1", "hang");
  ends.push(() => driver.kill("SIGKILL"));
  await until(() => loadPlay(t.f, P).status === "running" && inspectRun(t.f, loadPlay(t.f, P)).state === "live");
  sent(driver.pid);
  process.kill(driver.pid, "SIGSTOP");
  const stop = gw("stop", "acme/p1", "--force", "--comment", "Its terminal was suspended");
  expect(stop.code).toBe(0);
  expect(stop.out).toContain("Look in Clay");
  expect(stop.out).toContain(RECORD);
  expect(loadPlay(t.f, P).statusMessage).toContain(LOOK);
  const before = as();
  expect(before).toEqual({ status: "stopped", stage: "decompose", attempts: 1 });
  for (const args of [["retry", "acme/p1"], ["retry", "acme/p1", "--from", "decompose"], ["retry", "acme/p1", "--fresh-budget"]]) {
    const r = gw(...args);
    expect([args, r.code, r.err.includes(LOOK)]).toEqual([args, 1, true]);
  }
  for (const args of [["run", "acme/p1"], ["run"], ["resume"], ["run", "acme/p1", "--json"], ["resume", "--json"], ["show", "acme/p1", "--json"]]) {
    const r = gw(...args);
    expect([args, as()]).toEqual([args, before]);
    if (args[1] === "acme/p1") expect([args, r.out.includes("client resolve-call acme call-1"), /"command": ?"gw retry/.test(r.out)]).toEqual([args, true, false]);
  }
  expect(gw("client", "resolve-call", "acme", "call-1", "did-not-happen").code).toBe(0);
  const go = gw("retry", "acme/p1");
  expect(go.code).toBe(0);
  expect(loadPlay(t.f, P).stage).not.toBe("decompose");
});

test("every other way on holds too: reopen, approve, reject, the board's retry, the inbox, gw resume's list and the next step", () => {
  t = tempFactory();
  midBuild();
  sent(gone());
  stopPlay(t.f, P, { comment: "Its process was gone" });
  const before = as();
  expect(before).toEqual({ status: "stopped", stage: "build", attempts: 1 });
  expect(() => reopenGate(t.f, P, { gate: "A", comment: "Use the domain to match, not the name" })).toThrow(LOOK);
  for (const decision of ["approved", "rejected"] as const) expect(() => decideGate(t.f, P, { gate: "A", decision, comment: "Use the domain to match, not the name" })).toThrow();
  expect(() => resetForRetry(t.f, P)).toThrow(LOOK); // what the board's r does
  expect(nextStep(t.f, loadPlay(t.f, P))).toMatchObject({ action: "resolve_call", command: RECORD, needsHuman: true });
  expect(listInbox(t.f).filter((x) => /gw (?:retry|run|reopen)/.test(x.next ?? ""))).toEqual([]);
  expect(survey(t.f).items.find((x) => x.play.id === "p1")).toMatchObject({ resume: false, why: expect.stringContaining(LOOK) });
  expect(as()).toEqual(before);
  resolveInterruptedCall(t.f, "acme", "call-1", "did-not-happen", { by: "pat" });
  expect(nextStep(t.f, loadPlay(t.f, P))).toMatchObject({ command: "gw retry acme/p1" });
  expect(resetForRetry(t.f, P)).toMatchObject({ status: "ready", stage: "build" });
});

test("a run that was cut short any other way is looked at before it goes on: gw retry on a dead run, and one a signal ended", async () => {
  t = tempFactory();
  midBuild();
  sent(gone());
  expect(() => resetForRetry(t.f, P)).toThrow(LOOK);
  expect(loadPlay(t.f, P)).toMatchObject({ status: "blocked", statusMessage: expect.stringContaining(LOOK) });
  expect(() => reopenGate(t.f, P, { gate: "A", comment: "Use the domain to match, not the name" })).toThrow(LOOK);
  expect(listInbox(t.f)).toMatchObject([{ play: "acme/p1", next: RECORD }]);
  // Stopped halfway through a stop, or by Ctrl-C.
  savePlay(t.f, { ...loadPlay(t.f, P), status: "ready", statusMessage: "Interrupted: gw received SIGINT; gw run resumes" });
  expect(gw("run", "acme/p1").code).toBe(3);
  expect(loadPlay(t.f, P)).toMatchObject({ status: "blocked", stage: "build", statusMessage: expect.stringContaining(LOOK) });
});

test("what nobody can record is shown once more before gw retry starts anything", () => {
  t = tempFactory();
  midBuild();
  mkdirSync(dirname(ledgerPath(t.f, "acme")), { recursive: true });
  savePlay(t.f, { ...loadPlay(t.f, P), attempts: loadPlay(t.f, P).attempts.map((a) => ({ ...a, ledger: { bytes: 5, sha: "0".repeat(64) } })) });
  writeFileSync(ledgerPath(t.f, "acme"), "");
  const stopped = stopPlay(t.f, P, { comment: "Its process was gone" });
  expect(stopped.statusMessage).toContain("Greenware can't tell which Clay calls it made");
  expect(() => resetForRetry(t.f, P, "build")).toThrow("starts nothing yet");
  expect(() => reopenGate(t.f, P, { gate: "A", comment: "Use the domain to match, not the name" })).toThrow("starts nothing yet");
  expect(resetForRetry(t.f, P)).toMatchObject({ status: "blocked", statusMessage: expect.stringContaining("Look in Clay") });
  expect(resetForRetry(t.f, P)).toMatchObject({ status: "ready", stage: "build" });
});

test("a stop with nothing open in Clay is as before: gw retry goes on", () => {
  t = tempFactory();
  midBuild();
  sent(gone(), { args: ["workflows", "get", "wf_1"], class: "read" });
  expect(stopPlay(t.f, P, { comment: "Its process was gone" }).statusMessage).not.toContain("Look in Clay");
  expect(resetForRetry(t.f, P)).toMatchObject({ status: "ready", stage: "build" });
});
