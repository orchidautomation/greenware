import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Factory } from "../src/core/factory.ts";
import { readLedger } from "../src/core/ledger.ts";
import { acquireLease, identityFields, inspectRun, type Lease, leasePath, machine, readLease, rereadBoot } from "../src/core/lease.ts";
import { createPlay } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/**
 * An update replaces gw's files while a v0.20.1 driver is still in memory. That code must read a run this version started
 * as live, or it takes the play over (ORCHID-759). `fixtures/lease-v0.20.1.ts.txt` is that release's src/core/lease.ts,
 * unchanged; here it runs on a simulated machine, beside this version on the same one.
 */
const HOST = "studio.local";
const dir = mkdtempSync(join(tmpdir(), "gw-old-lease-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The machine both versions see. `clock` is how far the clock was moved; macOS moves the boot instant along with it. */
const sim = { mac: true, clock: 0, up: 5 * 3600, tz: "local" };
const realNow = Date.now;
Object.assign(globalThis, { gwSim: sim });

// The two modules v0.20.1 reads the machine through, answering for the simulated one.
writeFileSync(join(dir, "os.ts"), `const sim = (globalThis as any).gwSim;
export const hostname = () => ${JSON.stringify(HOST)};
export const uptime = () => sim.up;
`);
writeFileSync(join(dir, "fs.ts"), `import * as fs from "node:fs";
export * from "node:fs";
const sim = (globalThis as any).gwSim;
const gone = (p: unknown) => sim.mac && String(p).startsWith("/proc");
export const readFileSync = ((p: string, ...rest: any[]) => {
  if (gone(p)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return (fs.readFileSync as any)(p, ...rest);
}) as typeof fs.readFileSync;
export const existsSync = (p: string) => !gone(p) && fs.existsSync(p);
`);
writeFileSync(join(dir, "child.ts"), `const sim = (globalThis as any).gwSim;
export const spawnSync = (_c: string, _a: string[]) => ({ status: 0, stdout: sim.tz === "local" ? "Fri 25 Dec 12:00:00 2026\\n" : "Fri Dec 25 17:00:00 2026\\n" });
`);

type Old = Pick<typeof import("../src/core/lease.ts"), "acquireLease" | "inspectRun" | "leaseExpiry" | "readLease">;
let copies = 0;
/** v0.20.1's lease code as one process has it: its boot id is read once and kept. */
async function v0201(): Promise<Old> {
  const path = join(dir, `lease-${copies++}.ts`);
  const core = join(import.meta.dir, "..", "src", "core");
  const text = readFileSync(join(import.meta.dir, "fixtures", "lease-v0.20.1.ts.txt"), "utf8");
  writeFileSync(path, text.replace(/from "\.\//g, `from "${core}/`).replace('"node:os"', '"./os.ts"').replace('"node:fs"', '"./fs.ts"').replace('"node:child_process"', '"./child.ts"'));
  return (await import(path)) as Old;
}

const real = { ...machine };
let t: TempFactory;
const held: Lease[] = [];
beforeEach(() => {
  Object.assign(sim, { clock: 0, up: 5 * 3600, tz: "local" });
  Date.now = () => realNow() + sim.clock;
});
afterEach(() => {
  for (const l of held.splice(0)) l.release();
  Date.now = realNow;
  Object.assign(machine, real);
  rereadBoot();
  t?.cleanup();
});

function on(mac: boolean): void {
  sim.mac = mac;
  Object.assign(machine, {
    hostname: () => HOST,
    uptime: () => sim.up,
    ...(mac ? { proc: "/nonexistent/proc", bootSession: () => "7C1D0C4E-1111-2222-3333-444455556666", ps: (_: number, fixed: boolean) => `S+   ${fixed ? "Fri Dec 25 17:00:00 2026" : "Fri 25 Dec 12:00:00 2026"}` } : {}),
  });
  rereadBoot();
}

for (const mac of [true, false]) {
  const where = mac ? "a Mac" : "Linux";
  for (const [when, change] of [["at once", () => {}], ["after the clock went forward an hour", () => void (sim.clock = 3600_000)], ["after the clock went back an hour", () => void (sim.clock = -3600_000)], ["from another time zone", () => void (sim.tz = "cron")]] as const) {
    test(`on ${where}, v0.20.1 in memory leaves this version's live run alone, ${when}`, async () => {
      t = tempFactory();
      const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
      on(mac);
      // The old driver read its boot id before anything changed.
      const old = await v0201();
      const other = createPlay(t.f, "acme", "route demo requests to reps", { id: "p2" });
      const its = old.acquireLease(t.f, other, "run-old");
      if ("busy" in its) throw new Error("busy");
      held.push(its);
      const mine = acquireLease(t.f, ref, "run-new");
      if ("busy" in mine) throw new Error("busy");
      held.push(mine);
      change();
      mine.heartbeat();
      expect(old.leaseExpiry(old.readLease(t.f, ref)!)).toBeNull();
      expect(old.inspectRun(t.f, { ...ref, status: "ready" } as never).state).toBe("live");
      expect(old.acquireLease(t.f, ref, "run-takeover")).toHaveProperty("busy");
      // And this version reads its own lease whole.
      expect(readLease(t.f, ref)).toMatchObject({ bootId: mine.info.bootId, pidStart: mine.info.pidStart });
      expect(inspectRun(t.f, { ...ref, status: "ready" } as never)).toMatchObject({ state: "live" });
    });
  }
}

test("a Linux lease keeps the fields every version reads; a Mac's are apart, where v0.20.1 doesn't look", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const fields = (mac: boolean) => {
    on(mac);
    const l = acquireLease(t.f, ref, "run-new");
    if ("busy" in l) throw new Error("busy");
    const keys = Object.keys(JSON.parse(readFileSync(leasePath(t.f, ref), "utf8")) as object).sort();
    l.release();
    return keys;
  };
  expect(fields(false)).toEqual(["bootId", "heartbeatAt", "host", "pid", "pidStart", "quietUntil", "runId", "startedAt"]);
  expect(fields(true)).toEqual(["heartbeatAt", "host", "macBoot", "macStart", "pid", "quietUntil", "runId", "startedAt"]);
});

test("a Clay call in flight on a Mac is recorded the same way, and this version still knows whose it is", () => {
  t = tempFactory();
  on(true);
  const f: Factory = t.f;
  const line = (over: object) => ({ phase: "started", callId: "c1", ts: new Date().toISOString(), play: null, stage: "human", mode: "twin", args: [], class: "write", pid: process.pid, host: HOST, deadline: new Date(realNow() + 60_000).toISOString(), ...identityFields(), ...over });
  const entry = line({});
  expect(entry).not.toHaveProperty("bootId");
  expect(entry).not.toHaveProperty("start");
  const ledger = join(f.root, "clients", "acme", "ledger.jsonl");
  writeFileSync(ledger, `${JSON.stringify(entry)}\n${JSON.stringify(line({ callId: "c2", macStart: "utc Thu Dec 24 09:00:00 2026" }))}\n`);
  const read = readLedger(f, "acme");
  expect(read.inFlight.map((s) => s.callId)).toEqual(["c1"]);
  expect(read.interrupted.map((s) => s.callId)).toEqual(["c2"]);
});
