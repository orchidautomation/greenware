import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stopPlay } from "../src/core/engine.ts";
import { bootId, hostName, inspectRun, leasePath, STALE_MS } from "../src/core/lease.ts";
import { createPlay, loadPlay, type PlayRef, savePlay } from "../src/core/play.ts";
import { deadRuns } from "../src/core/resume.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { spawnDriver, until } from "./run-helpers.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-770, part 2: after a reboot, one command goes on with every play whose run died.

setDefaultTimeout(60_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let t: TempFactory;
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  t?.cleanup();
});

/** `gw resume`, in a process of its own. */
async function resume(...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_SCENARIO: "lookalikes", GW_NO_UPDATE_CHECK: "1" };
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const p = Bun.spawn([process.execPath, MAIN, "resume", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const play = (id: string, over: Partial<PlayState> = {}): PlayRef => {
  createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id });
  savePlay(t.f, { ...loadPlay(t.f, { client: "acme", id }), ...over });
  return { client: "acme", id };
};
function lease(ref: PlayRef, info: Record<string, unknown>) {
  const now = new Date().toISOString();
  mkdirSync(dirname(leasePath(t.f, ref)), { recursive: true });
  writeFileSync(leasePath(t.f, ref), JSON.stringify({ pid: 1, host: hostName(), runId: "r", startedAt: now, heartbeatAt: now, ...info }));
}
const interrupted = (reason: string): Partial<PlayState> => ({ status: "ready", statusMessage: `Interrupted: ${reason}; gw run resumes` });
const verdict = (id: string) => deadRuns(t.f).find((x) => x.play.id === id)!;

test("it goes on with the dead runs, leaves every other play with the reason, and the second time does nothing", async () => {
  t = tempFactory();
  // Killed while a stage ran, as a power cut does.
  play("killed");
  const dead = spawnDriver(t.f.root, "killed", "hang");
  await until(() => loadPlay(t.f, { client: "acme", id: "killed" }).status === "running");
  dead.kill("SIGKILL");
  await dead.exited;
  // Another gw on this machine runs this one now.
  const live = play("live");
  const driver = spawnDriver(t.f.root, "live", "hang");
  stops.push(() => driver.kill("SIGKILL"));
  await until(() => loadPlay(t.f, live).status === "running" && inspectRun(t.f, loadPlay(t.f, live)).state === "live");
  lease(play("elsewhere", { status: "running" }), { host: "other-laptop" });
  play("gate", { stage: "gate_a", status: "gate", statusMessage: "Gate A: waiting" });
  stopPlay(t.f, play("stopped"), { comment: "The client paused this campaign" });
  play("ctrl-c", interrupted("gw received SIGINT"));
  play("never");
  // Its driver may still be writing its own state; what a resume would change is its stage, status and attempts' ends.
  const state = (id: string) => (({ stage, status, statusMessage, attempts, attemptSeq }) => ({ stage, status, statusMessage, attemptSeq, ended: attempts.map((a) => a.outcome) }))(loadPlay(t.f, { client: "acme", id }));
  const before = Object.fromEntries(["live", "elsewhere", "gate", "stopped", "ctrl-c", "never"].map((id) => [id, state(id)]));

  const first = await resume();
  expect(first.err).not.toContain("gw:");
  expect(first.code).toBe(0);
  expect(first.out).toMatch(/^resuming acme\/killed \(Decompose\): its run died: pid \d+ on \S+ is gone$/m);
  expect(loadPlay(t.f, { client: "acme", id: "killed" })).toMatchObject({ stage: "clarify", status: "waiting_human" });
  for (const [id, why] of [
    ["live", /pid \d+ is running it/], ["elsewhere", /other-laptop runs it \(last heartbeat /], ["gate", /waits for your decision at Gate A/],
    ["stopped", /a person stopped it/], ["ctrl-c", /a person stopped its run with Ctrl-C/], ["never", /ready, and no run of it died/],
  ] as const) {
    expect(first.out).toMatch(new RegExp(`^left acme/${id} \\([^)]+\\): ${why.source}`, "m"));
    expect(state(id)).toEqual(before[id]!);
  }

  const settled = loadPlay(t.f, { client: "acme", id: "killed" });
  const second = await resume("--json");
  const said = JSON.parse(second.out) as { resumed: unknown[]; left: { ref: string; why: string }[] };
  expect(second.code).toBe(0);
  expect(said.resumed).toEqual([]);
  expect(said.left.map((x) => x.ref).sort()).toEqual(["ctrl-c", "elsewhere", "gate", "killed", "live", "never", "stopped"].map((x) => `acme/${x}`));
  expect(loadPlay(t.f, { client: "acme", id: "killed" })).toEqual(settled);
});

test("two at once run a dead play once", async () => {
  t = tempFactory();
  const ref = play("p", { status: "running" });
  const [a, b] = await Promise.all([resume(), resume()]);
  expect([a.code, b.code]).toEqual([0, 0]);
  const after = loadPlay(t.f, ref);
  expect(after).toMatchObject({ stage: "clarify", status: "waiting_human" });
  expect(after.attempts.filter((x) => x.outcome !== "interrupted").map((x) => x.stage)).toEqual(["decompose", "clarify"]);
});

test("--detach starts them in the background", async () => {
  t = tempFactory();
  const refs = ["one", "two"].map((id) => play(id, { status: "running" }));
  const r = await resume("--detach", "--json");
  const said = JSON.parse(r.out) as { resumed: { ref: string; ok: boolean }[] };
  expect(said.resumed.map((x) => [x.ref, x.ok]).sort()).toEqual([["acme/one", true], ["acme/two", true]]);
  await until(() => refs.every((x) => loadPlay(t.f, x).status === "waiting_human" && !existsSync(leasePath(t.f, x))));
  expect(readFileSync(join(t.f.root, ".greenware", "logs", "acme--one.log"), "utf8")).toContain("gw run acme/one");
});

test("which runs count as dead: another host's once its heartbeat is old, a signal nobody typed, and one killed between stages", () => {
  t = tempFactory();
  lease(play("old-host", { status: "running" }), { host: "other-laptop", heartbeatAt: new Date(Date.now() - STALE_MS - 1000).toISOString() });
  lease(play("fresh-host", { status: "running" }), { host: "other-laptop", heartbeatAt: new Date(Date.now() - STALE_MS + 30_000).toISOString() });
  play("term", interrupted("gw received SIGTERM"));
  play("hup", interrupted("gw received SIGHUP"));
  lease(play("between"), { bootId: `${bootId()}-before`, pid: process.pid });
  lease(play("gate-left", { stage: "gate_b", status: "gate" }), { bootId: `${bootId()}-before` });
  play("blocked", { status: "blocked", statusMessage: "Publish: could not reach Clay" });
  play("done", { stage: "document", status: "done" });
  expect(verdict("old-host")).toMatchObject({ resume: true });
  expect(verdict("fresh-host")).toMatchObject({ resume: false });
  expect(verdict("term")).toMatchObject({ resume: true, why: "its run was cut short: gw received SIGTERM" });
  expect(verdict("hup").resume).toBe(true);
  expect(verdict("between")).toMatchObject({ resume: true });
  expect(verdict("gate-left")).toMatchObject({ resume: false, why: "waits for your decision at Gate B" });
  expect(verdict("blocked").resume).toBe(false);
  expect(verdict("done")).toBeUndefined();
});

test("a stage's agent can't resume other plays", async () => {
  t = tempFactory();
  const ref = play("p", { status: "running" });
  const p = Bun.spawnSync([process.execPath, MAIN, "resume"], { env: { ...process.env, GW_HOME: t.f.root, GW_STAGE: "build" }, stdout: "pipe", stderr: "pipe" });
  expect(p.exitCode).toBe(1);
  expect(loadPlay(t.f, ref).status).toBe("running");
});
