import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeStamp, gitHead, LOADED_CODE, markUpdating, setInstalledStampForTest, updateInProgress, updateMarker } from "../src/core/engine-version.ts";
import { acquireLease, bootId, hostName, procStartTime } from "../src/core/lease.ts";
import { playConfigMessage } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { activitySentence, reloadArgv, runWatch } from "../src/herdr/watch.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { until } from "./run-helpers.ts";

// Every Herdr call is a real subprocess (the fake herdr).
setDefaultTimeout(30_000);

let t: TempFactory | undefined;
const savedState = process.env.GREENWARE_STATE_DIR;
afterEach(() => {
  setInstalledStampForTest(undefined);
  if (savedState === undefined) delete process.env.GREENWARE_STATE_DIR;
  else process.env.GREENWARE_STATE_DIR = savedState;
  t?.cleanup();
  t = undefined;
});

const FAKE = join(import.meta.dir, "fake-herdr.ts");

function setup() {
  t = tempFactory();
  t.f.config.herdr.maestro = false;
  process.env.GREENWARE_STATE_DIR = join(t.f.root, "state");
  const log = join(t.f.root, "herdr-calls.log");
  writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_SCRIPT = "{}";
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  // At Gate A: nothing for the driver to advance, so it is idle between stages.
  savePlay(t.f, { ...loadPlay(t.f, play), stage: "gate_a", status: "gate" });
  return { f: t.f, play, herdr: new Herdr({ bin: FAKE }) };
}

const NEWER = { version: "99.0.0", commit: "b".repeat(40) };
const reloads = (f: TempFactory["f"], play: ReturnType<typeof setup>["play"]) =>
  readEvents(f, play).filter((e) => e.type === "note" && typeof (e.data as { reload?: unknown }).reload === "string");

test("the loaded copy is read at startup", () => {
  expect(LOADED_CODE).not.toBeNull();
});

test("a driver whose install changed while idle hands over to the new code once, and logs it", async () => {
  const { f, play, herdr } = setup();
  setInstalledStampForTest(NEWER);
  let n = 0;
  await runWatch(f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 6, intervalMs: 5, settleMs: 0, render: () => {}, reload: () => void n++ });
  expect(n).toBe(1);
  const notes = reloads(f, play);
  expect(notes).toHaveLength(1);
  expect((notes[0]!.data as { to: string }).to).toBe("99.0.0");
  expect(String((notes[0]!.data as { reload: string }).reload)).toContain("→ 99.0.0 @ bbbbbbb");
  expect(activitySentence(notes[0]!)).toStartWith("Picked up the updated Greenware (");
});

test("a driver whose install has not changed never reloads", async () => {
  const { f, play, herdr } = setup();
  setInstalledStampForTest(LOADED_CODE);
  let n = 0;
  await runWatch(f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 4, intervalMs: 5, settleMs: 0, render: () => {}, reload: () => void n++ });
  expect(n).toBe(0);
  expect(reloads(f, play)).toHaveLength(0);
});

test("a driver mid-stage waits: it reloads only once its run is over", async () => {
  const { f, play, herdr } = setup();
  // This process runs the play's stage (advance() holds the run lease for the whole stage).
  savePlay(f, { ...loadPlay(f, play), stage: "plan", status: "running" });
  const lease = acquireLease(f, play, "run-1");
  if (!("info" in lease)) throw new Error("expected the lease");
  setInstalledStampForTest(NEWER);
  let n = 0;
  const opts = { drive: true, herdr, paneId: "w1:p1", maxTicks: 4, intervalMs: 5, settleMs: 0, render: () => {}, reload: () => void n++ };
  await runWatch(f, play, opts);
  expect(n).toBe(0);
  expect(reloads(f, play)).toHaveLength(0);
  // The stage ended at a gate and released its lease: the next idle tick hands over.
  lease.release();
  savePlay(f, { ...loadPlay(f, play), stage: "gate_a", status: "gate" });
  await runWatch(f, play, opts);
  expect(n).toBe(1);
});

test("a driver waits while gw update is still running, and until the new copy settles", async () => {
  const { f, play, herdr } = setup();
  setInstalledStampForTest(NEWER);
  let n = 0;
  const done = markUpdating();
  expect(updateInProgress()).toBe(true);
  await runWatch(f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 4, intervalMs: 5, settleMs: 0, render: () => {}, reload: () => void n++ });
  expect(n).toBe(0);
  done();
  expect(updateInProgress()).toBe(false);
  // Settling: a change younger than settleMs waits.
  await runWatch(f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 4, intervalMs: 5, settleMs: 60_000, render: () => {}, reload: () => void n++ });
  expect(n).toBe(0);
});

test("a marker left by a killed update doesn't hold drivers back", () => {
  setup();
  mkdirSync(join(process.env.GREENWARE_STATE_DIR!), { recursive: true });
  writeFileSync(updateMarker(), JSON.stringify({ pid: 2 ** 22 + 12345 }));
  expect(updateInProgress()).toBe(false);
  writeFileSync(updateMarker(), "not json");
  expect(updateInProgress()).toBe(false);
});

test("a marker whose pid now belongs to another process doesn't hold drivers back", () => {
  setup();
  mkdirSync(join(process.env.GREENWARE_STATE_DIR!), { recursive: true });
  // This test's own pid is alive, but the marker recorded a different start: a killed update's pid, reused.
  writeFileSync(updateMarker(), JSON.stringify({ pid: process.pid, host: hostName(), bootId: bootId(), start: "not-this-process" }));
  expect(updateInProgress()).toBe(false);
  // The same process, identified: an update in flight.
  writeFileSync(updateMarker(), JSON.stringify({ pid: process.pid, host: hostName(), bootId: bootId(), start: procStartTime(process.pid) }));
  expect(updateInProgress()).toBe(true);
});

test("a failed re-exec is logged once and the driver keeps going", async () => {
  const { f, play, herdr } = setup();
  setInstalledStampForTest(NEWER);
  let n = 0;
  await runWatch(f, play, {
    drive: true, herdr, paneId: "w1:p1", maxTicks: 5, intervalMs: 5, settleMs: 0, render: () => {},
    reload: () => {
      n++;
      throw new Error("no execve");
    },
  });
  expect(n).toBe(1);
  const failed = reloads(f, play).filter((e) => (e.data as { reload: string }).reload === "failed");
  expect(failed).toHaveLength(1);
  expect(activitySentence(failed[0]!)).toBeNull();
});

test("after a failed re-exec the driver starts no stage, even when the version didn't change", async () => {
  const { f, play, herdr } = setup();
  // A pull that keeps the version: the engine's version check can't catch this one, so the driver must hold.
  setInstalledStampForTest({ version: LOADED_CODE!.version, commit: "d".repeat(40) });
  await runWatch(f, play, {
    drive: true, herdr, paneId: "w1:p1", maxTicks: 5, intervalMs: 5, settleMs: 0, render: () => {},
    reload: () => {
      // The play becomes ready to advance just as the reload fails: the following ticks must not start it.
      savePlay(f, { ...loadPlay(f, play), stage: "decompose", status: "ready" });
      throw new Error("no execve");
    },
  });
  expect(readEvents(f, play).some((e) => e.type === "stage.started")).toBe(false);
  expect(loadPlay(f, play).status).toBe("ready");
});

test("a tsconfig.json in the play folder: the driver says what to delete, starts no stage, and reloads once it is gone", async () => {
  const { f, play, herdr } = setup();
  setInstalledStampForTest(NEWER);
  const cwd = process.cwd();
  const file = join(realpathSync(playDir(f, play)), "tsconfig.json");
  let reloaded = 0;
  let advanced = 0;
  let screen = "";
  const watch = (drive: boolean, maxTicks: number) =>
    runWatch(f, play, {
      drive, herdr, paneId: "w1:p1", maxTicks, intervalMs: 5, settleMs: 0,
      render: (s) => void (screen = s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ")),
      reload: () => void reloaded++,
      advance: (async () => void advanced++) as never,
    });
  const next = "and this tab loads the updated Greenware by itself";
  const waiting = `Waiting to load the updated Greenware: delete ${file}`;
  const herdrSaw = () => readFileSync(process.env.FAKE_HERDR_LOG!, "utf8");
  process.chdir(playDir(f, play));
  try {
    writeFileSync(file, "{}");
    const run = watch(true, 100_000);
    await until(() => screen.includes(next));
    expect(screen).toContain(playConfigMessage(file, `${next}. The play is safe; its next stage waits until then`));
    // At a gate the person's review still comes first in Herdr's list.
    expect(herdrSaw()).not.toContain(waiting);
    // Approved: the next stage waits, the play stays ready, and Herdr shows why.
    savePlay(f, { ...loadPlay(f, play), stage: "build", status: "ready" });
    await until(() => herdrSaw().includes(waiting));
    await Bun.sleep(100);
    expect([advanced, reloaded, loadPlay(f, play).status]).toEqual([0, 0, "ready"]);
    const notes = reloads(f, play);
    expect(notes.map((e) => (e.data as { reload: string }).reload)).toEqual(["waiting"]);
    expect(activitySentence(notes[0]!)).toBe(waiting);
    // Another gw update while it waits: this driver's code is still the old one, so the stage still waits.
    const done = markUpdating();
    await Bun.sleep(100);
    expect([advanced, reloaded, loadPlay(f, play).status]).toEqual([0, 0, "ready"]);
    expect(screen).toContain(next);
    done();
    await Bun.sleep(100);
    expect([advanced, reloaded, reloads(f, play).length]).toEqual([0, 0, 1]);
    // Deleted: the same tab goes on by itself.
    rmSync(file);
    await run;
    expect([advanced, reloaded, loadPlay(f, play).status]).toEqual([0, 1, "ready"]);

    // Someone only watching is told too, without the driver's note or its promise about the next stage.
    writeFileSync(file, "{}");
    const logged = reloads(f, play).length;
    await watch(false, 4);
    expect(screen).toEndWith(playConfigMessage(file, next));
    expect([advanced, reloaded, reloads(f, play).length]).toEqual([0, 1, logged]);
  } finally {
    process.chdir(cwd);
  }
});

test("codeStamp follows a checkout's commit: branch, packed ref, detached HEAD, worktree gitfile", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-stamp-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    expect(codeStamp(dir)).toEqual({ version: "1.2.3", commit: null }); // a release install
    const a = "a".repeat(40);
    const c = "c".repeat(40);
    mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, ".git", "packed-refs"), `# pack-refs with: peeled\n${c} refs/heads/main\n`);
    expect(gitHead(dir)).toBe(c);
    writeFileSync(join(dir, ".git", "refs", "heads", "main"), `${a}\n`);
    expect(codeStamp(dir)).toEqual({ version: "1.2.3", commit: a });
    writeFileSync(join(dir, ".git", "HEAD"), `${c}\n`);
    expect(gitHead(dir)).toBe(c);
    writeFileSync(join(dir, ".git", "HEAD"), "ref: ../../etc/passwd\n");
    expect(gitHead(dir)).toBeNull();
    // A linked worktree: .git is a file pointing at its folder, refs live in the common dir.
    const wt = join(dir, "wt");
    mkdirSync(join(dir, ".git", "worktrees", "wt"), { recursive: true });
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), `gitdir: ${join(dir, ".git", "worktrees", "wt")}\n`);
    writeFileSync(join(dir, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, ".git", "worktrees", "wt", "commondir"), "../..\n");
    expect(gitHead(wt)).toBe(a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reloading driver keeps Bun's flags and never reads a bunfig.toml or .env from the play folder", () => {
  const root = mkdtempSync(join(tmpdir(), "gw-root-"));
  try {
    const argv = ["/usr/bin/bun", `${root}/src/cli/main.ts`, "watch", "acme/p1", "--drive"];
    // A copy without its own runtime config: the flags the driver was started with carry over, plus --no-env-file.
    expect(reloadArgv(argv, ["--config", "/pinned.toml", "--smol"], root)).toEqual(["/usr/bin/bun", "--smol", "--config=/pinned.toml", "--no-env-file", ...argv.slice(1)]);
    // A driver started with no flags (before ORCHID-332) still never reads .env from the play folder.
    expect(reloadArgv(argv, [], root)).toEqual(["/usr/bin/bun", "--no-env-file", ...argv.slice(1)]);
    // A copy that ships its own empty runtime config: that one is pinned.
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "runtime.bunfig.toml"), "");
    expect(reloadArgv(argv, ["--config=/old.toml", "--no-env-file"], root)).toEqual(["/usr/bin/bun", `--config=${join(root, "src", "runtime.bunfig.toml")}`, "--no-env-file", ...argv.slice(1)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
