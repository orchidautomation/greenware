import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { twinLockPath } from "../src/clay/twin-faults.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const PLAYS = ["a", "b", "c", "d"];

test("processes that create fields at the same time all get distinct fields (GREE-15 #8, twin half)", async () => {
  t = tempFactory();
  const startAt = Date.now() + 1500;
  const procs = PLAYS.map((who) => Bun.spawn([process.execPath, join(import.meta.dir, "twin-workers", "fields.ts"), t.f.root, who, String(startAt)], { stdout: "inherit", stderr: "inherit" }));
  expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0]);
  const state = JSON.parse(readFileSync(join(t.f.root, ".greenware", "twin", "state.json"), "utf8")) as { fields: Array<{ id: string; name: string } | null> };
  const fields = state.fields.filter((f) => f !== null);
  expect(fields.length).toBe(PLAYS.length * 25);
  expect(new Set(fields.map((f) => f.id)).size).toBe(fields.length);
  expect(fields.some((f) => / \(\d+\)$/.test(f.name))).toBe(false);
});

test("a lock left by a dead process does not block the twin", () => {
  t = tempFactory();
  const dead = Bun.spawnSync(["true"]);
  mkdirSync(dirname(twinLockPath(t.f.root)), { recursive: true });
  writeFileSync(twinLockPath(t.f.root), String(dead.pid ?? 999_999));
  const twin = new ClayTwin(t.f.root);
  expect(twin.exec(["workflows", "create", "--name", "after the crash"], process.cwd())?.exitCode).toBe(0);
  expect(twin.exec(["workflows", "list"], process.cwd())?.stdout).toContain("after the crash");
});

test("a lock held by a live process is waited for, then released", async () => {
  t = tempFactory();
  const lock = twinLockPath(t.f.root);
  const holder = Bun.spawn([process.execPath, "-e", `
    import { withTwinLock, sleepSync } from "${join(import.meta.dir, "../src/clay/twin-store.ts")}";
    withTwinLock(process.argv[1], () => { console.log("held"); sleepSync(600); });`, lock], { stdout: "pipe" });
  const reader = holder.stdout.getReader();
  await reader.read();
  const started = Date.now();
  const r = new ClayTwin(t.f.root).exec(["workflows", "create", "--name", "waited"], process.cwd());
  expect(r?.exitCode).toBe(0);
  expect(Date.now() - started).toBeGreaterThan(300);
  await holder.exited;
});
