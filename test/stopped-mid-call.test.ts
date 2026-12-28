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
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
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

// Ctrl-C leaves a play ready. Its Gate A approval is gone, so the gate has to be reopened anyway; the lost answer still comes first.
test.each([
  ["build", "A", ["workflows", "create", "--name", "x"]],
  // Its publish and go-live edits are read back in Clay before anything is sent; approving a held request is not.
  ["publish", "A", ["approvals", "approve", "aar_1"]],
  ["publish", "B", ["approvals", "approve", "aar_1"]],
] as const)("Ctrl-C at %s with a lost answer: gw reopen --gate %s starts nothing either until somebody has looked in Clay", (stage, gate, args) => {
  t = tempFactory();
  midBuild();
  const { attempts } = loadPlay(t.f, P);
  savePlay(t.f, { ...loadPlay(t.f, P), stage, status: "ready", statusMessage: "Interrupted: gw received SIGINT; gw run resumes", attempts: attempts.map((a) => ({ ...a, stage, outcome: "interrupted" as const })), ...(stage === "publish" ? { began: { stage, ledger: markLedger(t.f, "acme") } } : {}) });
  sent(gone(), { stage, args });
  const reopen = () => reopenGate(t.f, P, { gate, comment: "Use the domain to match, not the name" });
  expect(reopen).toThrow(`\`clay ${args[0]} ${args[1]}`);
  expect(reopen).toThrow(RECORD); // and again, now that the play says so itself
  expect(loadPlay(t.f, P)).toMatchObject({ status: "blocked", stage, statusMessage: expect.stringContaining("may or may not have reached Clay") });
  expect(nextStep(t.f, loadPlay(t.f, P)).command).toBe(RECORD);
  resolveInterruptedCall(t.f, "acme", "call-1", "did-not-happen", { by: "pat" });
  reopen();
  expect(loadPlay(t.f, P)).toMatchObject({ status: "ready", stage: gate === "A" ? "spec" : "build" });
});

test("the same where nobody can tell what was sent: gw reopen on a ready play asks for the code first", () => {
  t = tempFactory();
  ledgerCut("ready");
  savePlay(t.f, { ...loadPlay(t.f, P), statusMessage: "Interrupted: gw received SIGINT; gw run resumes" });
  const reopen = (looked?: string) => reopenGate(t.f, P, { gate: "A", comment: "Use the domain to match, not the name", ...(looked ? { looked } : {}) });
  expect(reopen).toThrow("Greenware can't tell which Clay calls it made");
  const code = codeIn(loadPlay(t.f, P).statusMessage);
  expect(reopen).toThrow(code);
  reopen(code);
  expect(loadPlay(t.f, P)).toMatchObject({ status: "ready", stage: "spec" });
});

/** Build, with a ledger that can't say any more which calls it made. */
function ledgerCut(status: PlayState["status"] = "running") {
  midBuild();
  mkdirSync(dirname(ledgerPath(t.f, "acme")), { recursive: true });
  savePlay(t.f, { ...loadPlay(t.f, P), status, attempts: loadPlay(t.f, P).attempts.map((a) => ({ ...a, ledger: { bytes: 5, sha: "0".repeat(64) } })) });
  writeFileSync(ledgerPath(t.f, "acme"), "");
}
const codeIn = (message: string | undefined) => /gw retry acme\/p1 --looked ([0-9a-f]{6})\. If you can't tell, leave it: the play waits, and nothing is sent/.exec(message ?? "")![1]!;

test("what nobody can record needs the code its message says: two gw retry in a row start nothing, nor does a flag or a guess", () => {
  t = tempFactory();
  ledgerCut();
  const { statusMessage } = stopPlay(t.f, P, { comment: "Its process was gone" });
  expect(statusMessage).toContain("Greenware can't tell which Clay calls it made");
  const code = codeIn(statusMessage);
  const before = as();
  for (const flags of [[], [], ["--from", "build"], ["--fresh-budget"], ["--looked", "000000"]]) {
    const r = gw("retry", "acme/p1", ...flags);
    expect([flags, r.code, r.err.includes("Nothing was started"), as()]).toEqual([flags, 1, true, before]);
  }
  expect(() => reopenGate(t.f, P, { gate: "A", comment: "Use the domain to match, not the name" })).toThrow("Nothing was started");
  // Neither the next step nor the inbox has a command that starts it without the code.
  const next = nextStep(t.f, loadPlay(t.f, P));
  expect(next).toMatchObject({ command: 'gw retry acme/p1 --looked "<the code in its message>"', needsHuman: true });
  expect(JSON.stringify(next)).not.toContain(code);
  expect(listInbox(t.f).filter((x) => /gw retry acme\/p1(?! --looked "<)/.test(x.next ?? ""))).toEqual([]);
  expect(resetForRetry(t.f, P, undefined, { looked: code })).toMatchObject({ status: "ready", stage: "build", statusMessage: expect.stringContaining("Retrying Build") });
  // The code was for that run only.
  expect(() => resetForRetry(t.f, P, undefined, { looked: code })).toThrow();
});

test("gw reopen takes the code too, and a code where nothing waits for one is refused", () => {
  t = tempFactory();
  ledgerCut();
  const code = codeIn(stopPlay(t.f, P, { comment: "Its process was gone" }).statusMessage);
  let said = "";
  try {
    reopenGate(t.f, P, { gate: "A", comment: "Use the domain to match, not the name", looked: code });
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).not.toContain("Nothing was started");
  t.cleanup();
  t = tempFactory();
  midBuild();
  stopPlay(t.f, P, { comment: "Its process was gone" });
  expect(() => resetForRetry(t.f, P, undefined, { looked: "abc123" })).toThrow("nothing of acme/p1 waits for --looked");
});

test("a flag doesn't skip the look on a run that has just died", () => {
  for (const opts of [{ from: "build" as const }, { freshBudget: true }, {}]) {
    t = tempFactory();
    ledgerCut();
    const { from, ...rest } = opts as { from?: "build"; freshBudget?: boolean };
    expect(() => resetForRetry(t.f, P, from, rest)).toThrow("Nothing was started");
    const play = loadPlay(t.f, P);
    expect(play).toMatchObject({ status: "blocked", stage: "build" });
    expect(resetForRetry(t.f, P, from, { ...rest, looked: codeIn(play.statusMessage) })).toMatchObject({ status: "ready", stage: "build" });
    t.cleanup();
  }
  t = tempFactory();
});

test("a damaged ledger's message names what Build could have made, from its plan", () => {
  t = tempFactory();
  ledgerCut();
  writeFileSync(join(playDir(t.f, P), "workflow.mmd"), "flowchart LR\n  T[Schedule: closed-won 45d] --> S[Similar companies x25]\n");
  writeFileSync(join(playDir(t.f, P), "prereqs.json"), JSON.stringify({ triggers: [{ name: "closed-won" }], audiences: [{ name: "[GREENWARE] p1: qualified" }] }));
  expect(stopPlay(t.f, P, { comment: "Its process was gone" }).statusMessage).toContain(
    "Build could have made a draft workflow, its trigger (closed-won), its steps (Schedule: closed-won 45d, Similar companies x25), the audience ([GREENWARE] p1: qualified), and test rows and test runs: look in Clay for those",
  );
});

test("a run an older gw began has no place in the ledger: gw stop, gw retry and gw run all say so", () => {
  const begin = () => {
    t = tempFactory();
    midBuild();
    savePlay(t.f, { ...loadPlay(t.f, P), attempts: loadPlay(t.f, P).attempts.map(({ ledger: _, ...a }) => a) });
  };
  const WHY = "an older gw began it and noted no place in the client's ledger";
  begin();
  expect(stopPlay(t.f, P, { comment: "Its process was gone" }).statusMessage).toContain(WHY);
  t.cleanup();
  begin();
  expect(() => resetForRetry(t.f, P)).toThrow(WHY);
  t.cleanup();
  begin();
  gw("run", "acme/p1");
  expect(loadPlay(t.f, P)).toMatchObject({ status: "blocked", statusMessage: expect.stringContaining(WHY) });
});

test("gw dying while it approves a held publish asks for one thing at a time: the approval's answer, then the request", () => {
  t = tempFactory();
  newPlay();
  savePlay(t.f, { ...loadPlay(t.f, P), stage: "publish", status: "running", began: { stage: "publish", ledger: markLedger(t.f, "acme") } });
  const line = { ts: new Date().toISOString(), play: "acme/p1", stage: "publish", mode: "twin", class: "gated" };
  mkdirSync(dirname(ledgerPath(t.f, "acme")), { recursive: true });
  appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ...line, callId: "call-0", args: ["workflows", "publish", "wf_1"], exitCode: 1, code: "approval_required", heldRequest: "aar_1" })}\n`);
  sent(gone(), { stage: "publish", args: ["approvals", "approve", "aar_1"], class: "gated" });
  const { statusMessage } = stopPlay(t.f, P, { comment: "Its process was gone" });
  expect(statusMessage).toContain("`clay approvals approve aar_1` may or may not have reached Clay");
  expect(statusMessage).toContain(RECORD);
  expect(statusMessage).not.toContain("--looked");
  expect(nextStep(t.f, loadPlay(t.f, P))).toMatchObject({ action: "resolve_call", command: RECORD });
  expect(() => resetForRetry(t.f, P)).toThrow(RECORD);
  resolveInterruptedCall(t.f, "acme", "call-1", "did-not-happen", { by: "pat" });
  // The approval never reached Clay, so the request still waits there: another thing to do, and another command.
  let said = "";
  try {
    resetForRetry(t.f, P);
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).toContain("Clay holds the publish for approval");
  expect(said).not.toContain("resolve-call");
  expect(resetForRetry(t.f, P, undefined, { looked: codeIn(said) })).toMatchObject({ status: "ready", stage: "publish" });
});

test("a stop with nothing open in Clay is as before: gw retry goes on", () => {
  t = tempFactory();
  midBuild();
  sent(gone(), { args: ["workflows", "get", "wf_1"], class: "read" });
  expect(stopPlay(t.f, P, { comment: "Its process was gone" }).statusMessage).not.toContain("Look in Clay");
  expect(resetForRetry(t.f, P)).toMatchObject({ status: "ready", stage: "build" });
});
