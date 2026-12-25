import { afterAll, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { stopPlay } from "../src/core/engine.ts";
import { type Lease, PlayBusyError, withPlayLease } from "../src/core/lease.ts";
import { createPlay } from "../src/core/play.ts";
import { tempFactory } from "./helpers.ts";

/**
 * Two processes must never hold one lock (ORCHID-759). Each "process" here is its own copy of the lock code, whose every
 * file operation can be stopped at: the others then act, and it carries on. Trying every stop forces each order instead of
 * waiting for luck. The same check run on v0.20.1's code (fixtures/lease-v0.20.1.ts.txt) finds two holders.
 */
setDefaultTimeout(120_000);

type Lib = typeof import("../src/core/lease.ts");
type Twin = typeof import("../src/clay/twin-store.ts");
const SRC = join(import.meta.dir, "..", "src");
const dir = mkdtempSync(join(tmpdir(), "gw-lock-race-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Called before each file operation of a copy with the copy's number. */
const stops: { at: ((who: number, op: string, paths: string) => void) | null; pids: Record<number, number> } = { at: null, pids: {} };
Object.assign(globalThis, { gwStops: stops });

let copies = 0;
function shims(who: number): void {
  const ops = ["closeSync", "existsSync", "fsyncSync", "linkSync", "mkdirSync", "openSync", "readFileSync", "readdirSync", "rmSync", "statSync", "writeFileSync", "writeSync"];
  // A real sync is slow and changes nothing another process sees: here it is only a stop.
  const hooked = ops.map((op) => `export const ${op} = ((...a: any[]) => { if (!String(a[0]).startsWith("/proc")) stops.at?.(${who}, "${op}", a.slice(0, 2).filter((x) => typeof x === "string").join(" ")); return ${op === "fsyncSync" ? "undefined" : `(fs.${op} as any)(...a)`}; }) as typeof fs.${op};`);
  writeFileSync(join(dir, `fs-${who}.ts`), `import * as fs from "node:fs";\nconst stops = (globalThis as any).gwStops;\n${hooked.join("\n")}\n`);
  writeFileSync(join(dir, `fsutil-${who}.ts`), `import * as u from "${SRC}/core/fsutil.ts";\nexport * from "${SRC}/core/fsutil.ts";\nexport const writeAtomic = ((...a: any[]) => { (globalThis as any).gwStops.at?.(${who}); return (u.writeAtomic as any)(...a); }) as typeof u.writeAtomic;\n`);
}
const hook = (text: string, who: number, from: string) =>
  text.replaceAll("process.pid", `((globalThis as any).gwStops.pids[${who}] ?? process.pid)`).replace(/from "\.\.?\/[^"]+"/g, (m) => `from "${join(from, m.slice(6, -1))}"`).replace(`"${SRC}/core/fsutil.ts"`, `"./fsutil-${who}.ts"`).replaceAll('"node:fs"', `"./fs-${who}.ts"`);

interface Proc { who: number; lib: Lib }
async function proc(version: "new" | "old"): Promise<Proc> {
  const who = copies++;
  shims(who);
  const text = readFileSync(version === "new" ? join(SRC, "core", "lease.ts") : join(import.meta.dir, "fixtures", "lease-v0.20.1.ts.txt"), "utf8");
  const path = join(dir, `lease-${who}.ts`);
  writeFileSync(path, hook(text, who, join(SRC, "core")));
  return { who, lib: (await import(path)) as Lib };
}

const realNow = Date.now;
const deadPid = Bun.spawnSync(["true"]).pid;
const ref = { client: "acme", id: "p1" };
let root = "";
let runs = 0;
const f = () => ({ root }) as never;

function fresh(): void {
  root = join(dir, `f${runs++}`);
}
beforeEach(() => {
  stops.at = null;
  stops.pids = {};
});

const locks = () => (existsSync(join(root, ".greenware", "locks")) ? readdirSync(join(root, ".greenware", "locks")) : []);

/** The lease file as the code itself places it. */
function leaseFile(p: Proc): string {
  return p.lib.leasePath(f(), ref);
}

function leaveDeadLease(p: Proc): void {
  mkdirSync(dirname(leaseFile(p)), { recursive: true });
  const ts = new Date().toISOString();
  writeFileSync(leaseFile(p), `${JSON.stringify({ pid: deadPid, host: p.lib.hostName(), runId: "run-dead", startedAt: ts, heartbeatAt: ts })}\n`);
}

/** Runs `main` in `p`, doing each act before the file operation it is set for. False when `p` finished before the last one. */
function interleave(p: Proc, main: () => void, acts: Array<[number, () => void]>): boolean {
  let n = 0;
  let next = 0;
  stops.at = (who) => {
    if (who !== p.who) return;
    const at = n++;
    while (next < acts.length && acts[next]![0] === at) {
      const act = acts[next++]![1];
      const outer = stops.at;
      stops.at = null;
      act();
      stops.at = outer;
    }
  };
  try {
    main();
  } finally {
    stops.at = null;
  }
  return next === acts.length;
}

/** Every pair of stops i <= j for two acts, until `p` finishes before them. Returns how many orders were tried. */
function everyPair(once: (i: number, j: number) => boolean): number {
  let tried = 0;
  for (let i = 0; ; i++) {
    let any = false;
    for (let j = i; once(i, j); j++) {
      any = true;
      tried++;
    }
    if (!any) return tried;
  }
}

class Holders {
  got: Lease[] = [];
  most = 0;
  take(p: Proc, runId: string, settleMs = 0): Lease | null {
    const l = p.lib.acquireLease(f(), ref, runId, { settleMs });
    if ("busy" in l) return null;
    this.got.push(l);
    this.most = Math.max(this.most, this.got.length);
    return l;
  }
  release(l: Lease | null | undefined): void {
    if (!l) return;
    this.got = this.got.filter((x) => x !== l);
    l.release();
  }
  /** What must be true at the end: at most one ever held it at once, and whoever has it still does. */
  problem(p: Proc): string | null {
    if (this.most > 1) return "two processes held the lock";
    if (this.got[0] && !this.got[0].held()) return "a live lock was removed";
    const left = locks().filter((n) => n !== basename(leaseFile(p)));
    return left.length ? `left behind: ${left.join(", ")}` : null;
  }
}

/** A holds; B asks; A lets go before one of B's steps and C asks before a later one. */
function releasedThenTaken(a: Proc, b: Proc, c: Proc): { tried: number; problems: string[] } {
  const problems: string[] = [];
  const tried = everyPair((i, j) => {
    fresh();
    const h = new Holders();
    const its = h.take(a, "run-a");
    const all = interleave(b, () => void h.take(b, "run-b", 5), [[i, () => h.release(its)], [j, () => void h.take(c, "run-c")]]);
    const wrong = h.problem(b);
    if (all && wrong) problems.push(`${i},${j}: ${wrong}`);
    for (const l of [...h.got]) h.release(l);
    return all;
  });
  return { tried, problems };
}

test("a lock let go and taken again while a third process asks for it has one holder, in every order", async () => {
  const [a, b, c] = [await proc("new"), await proc("new"), await proc("new")];
  const { tried, problems } = releasedThenTaken(a, b, c);
  expect(tried).toBeGreaterThan(20);
  expect(problems).toEqual([]);
});

test("the same check finds two holders in v0.20.1's code", async () => {
  const [a, b, c] = [await proc("old"), await proc("old"), await proc("old")];
  expect(releasedThenTaken(a, b, c).problems.some((p) => p.endsWith("two processes held the lock"))).toBe(true);
});

test("beside v0.20.1's code asking for the same lock there is one holder, whichever of the two is interrupted", async () => {
  for (const [vb, vc] of [["new", "old"], ["old", "new"]] as const) {
    for (const va of ["new", "old"] as const) {
      const [a, b, c] = [await proc(va), await proc(vb), await proc(vc)];
      expect({ va, vb, vc, problems: releasedThenTaken(a, b, c).problems }).toEqual({ va, vb, vc, problems: [] });
    }
  }
});

/** A dead process's lease, and maybe the `.reclaim` file of another: B clears them; C takes the lock and lets go in between. */
function deadCleared(b: Proc, c: Proc, d: Proc, leftover: boolean): { tried: number; problems: string[] } {
  const problems: string[] = [];
  const tried = everyPair((i, j) => {
    fresh();
    leaveDeadLease(b);
    if (leftover) {
      writeFileSync(`${leaseFile(b)}.reclaim`, String(deadPid));
      const old = new Date(Date.now() - 11_000);
      utimesSync(`${leaseFile(b)}.reclaim`, old, old);
    }
    const h = new Holders();
    let cs: Lease | null = null;
    const all = interleave(b, () => void h.take(b, "run-b", 5), [
      [i, () => void (cs = h.take(c, "run-c", 5))],
      [j, () => {
        if (i === j) return;
        h.release(cs);
        h.take(d, "run-d", 5);
      }],
    ]);
    const wrong = h.problem(b);
    if (all && wrong) problems.push(`${i},${j}: ${wrong}`);
    for (const l of [...h.got]) h.release(l);
    return all;
  });
  return { tried, problems };
}

test("a dead process's lock, and what it left of clearing another, is taken by one process, in every order", async () => {
  const [b, c, d] = [await proc("new"), await proc("new"), await proc("new")];
  for (const leftover of [false, true]) {
    const { tried, problems } = deadCleared(b, c, d, leftover);
    expect(tried).toBeGreaterThan(20);
    expect({ leftover, problems }).toEqual({ leftover, problems: [] });
  }
});

/**
 * The orders above stop one process at a time. Here three run in threads that stop before every file operation, and a
 * seeded choice says who goes on: a schedule that finds two holders finds them again. Each takes the lock, renews it and
 * lets it go. Returns how many of the schedules had two holders at once, or a holder whose lock was removed.
 */
async function schedules(versions: Array<"new" | "old">, start: "free" | "dead" | "leftover", count: number, untilWrong = false): Promise<{ took: number; wrong: number }> {
  const procs = await Promise.all(versions.map(proc));
  // Its own folder: bun keeps a listing of a folder it has imported from, and would not see a new file there.
  const file = join(mkdtempSync(join(dir, "thread-")), "thread.ts");
  // state: 0 running, 1 at a stop, 2 finished this round. go: main's permission to pass one stop.
  writeFileSync(file, `
    self.onmessage = async (e) => {
    const { sab, me, who, ref } = e.data;
    const v = new Int32Array(sab), N = 3, HOLDING = 6, WRONG = 7, TOOK = 8, ROUND = 9;
    const stop = () => {
      Atomics.store(v, me, 1); Atomics.notify(v, me);
      while (Atomics.compareExchange(v, N + me, 1, 0) !== 1) Atomics.wait(v, N + me, 0);
    };
    const pids = {};
    globalThis.gwStops = { at: null, pids };
    const lib = await import("${dir}/lease-" + who + ".ts");
    lib.hostName(); lib.bootId();
    postMessage("ready");
    for (let round = 0; ; round++) {
      while (Atomics.load(v, ROUND) <= round) Atomics.wait(v, ROUND, round);
      const f = { root: "${dir}/s" + v[10] + "-" + round };
      globalThis.gwStops.at = stop;
      for (const turn of [1, 2]) {
        const l = lib.acquireLease(f, ref, "run-" + me + "-" + turn, { settleMs: 3 });
        if ("busy" in l) continue;
        if (Atomics.add(v, HOLDING, 1) > 0) Atomics.store(v, WRONG, 1);
        Atomics.add(v, TOOK, 1);
        l.heartbeat();
        stop(); stop();
        if (!l.held()) Atomics.store(v, WRONG, 1);
        Atomics.sub(v, HOLDING, 1);
        l.release();
      }
      globalThis.gwStops.at = null;
      Atomics.store(v, me, 2); Atomics.notify(v, me);
    }
    };`);
  const v = new Int32Array(new SharedArrayBuffer(4 * 11));
  const base = procs[0]!.who;
  v[10] = base;
  const threads = await Promise.all(procs.map((p, me) => new Promise<Worker>((done, fail) => {
    const w = new Worker(file);
    w.onmessage = () => done(w);
    w.onerror = (e) => fail(new Error(e.message));
    w.postMessage({ sab: v.buffer, me, who: p.who, ref });
  })));
  let seed = 759;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let wrong = 0;
  try {
    for (let round = 0; round < count; round++) {
      root = join(dir, `s${base}-${round}`);
      mkdirSync(join(root, ".greenware", "locks"), { recursive: true });
      if (start !== "free") leaveDeadLease(procs[0]!);
      if (start === "leftover") {
        const old = new Date(Date.now() - 11_000);
        writeFileSync(`${leaseFile(procs[0]!)}.reclaim`, String(deadPid));
        utimesSync(`${leaseFile(procs[0]!)}.reclaim`, old, old);
      }
      for (const i of [0, 1, 2, 3, 4, 5, 6, 7]) v[i] = 0;
      Atomics.store(v, 9, round + 1);
      Atomics.notify(v, 9);
      let who = 0;
      let left = 0;
      for (;;) {
        for (const i of [0, 1, 2]) while (Atomics.load(v, i) === 0) if (Atomics.wait(v, i, 0, 20_000) === "timed-out") throw new Error(`thread ${i} hangs in round ${round}`);
        const ready = [0, 1, 2].filter((i) => v[i] === 1);
        if (!ready.length) break;
        if (left-- <= 0 || !ready.includes(who)) {
          who = ready[Math.floor(random() * ready.length)]!;
          left = Math.floor(random() * 14);
        }
        Atomics.store(v, who, 0);
        Atomics.store(v, 3 + who, 1);
        Atomics.notify(v, 3 + who);
      }
      if (v[7]) wrong++;
      rmSync(root, { recursive: true, force: true });
      if (untilWrong && wrong) break;
    }
  } finally {
    for (const w of threads) w.terminate();
  }
  return { took: v[8]!, wrong };
}

test("three processes stopped at any step, in 900 chosen orders: never two holders; v0.20.1's code has them", async () => {
  for (const start of ["free", "dead", "leftover"] as const) {
    const now = await schedules(["new", "new", "new"], start, 300);
    expect(now.took).toBeGreaterThan(300);
    expect({ start, wrong: now.wrong }).toEqual({ start, wrong: 0 });
  }
  expect((await schedules(["old", "old", "old"], "leftover", 1500, true)).wrong).toBe(1);
});

// Not from "leftover": v0.20.1 removes a `.reclaim` file it saw to be old even when another process has replaced it since.
test("one v0.20.1 process among them, in 600 chosen orders: never two holders", async () => {
  for (const start of ["free", "dead"] as const) {
    expect({ start, wrong: (await schedules(["new", "old", "new"], start, 300)).wrong }).toEqual({ start, wrong: 0 });
  }
});

test("neither letting go nor a heartbeat touches a lock another process has taken since", async () => {
  const run = (a: Proc, c: Proc, act: "release" | "heartbeat"): string[] => {
    const problems: string[] = [];
    for (let k = 0; ; k++) {
      fresh();
      const l = a.lib.acquireLease(f(), ref, "run-a");
      if ("busy" in l) throw new Error("busy");
      let taken: Lease | null = null;
      let text = "";
      const all = interleave(a, () => void l[act](), [[k, () => {
        // What `gw stop --force` does to a run it could not end, and then the next run.
        c.lib.breakLease(f(), ref);
        const next = c.lib.acquireLease(f(), ref, "run-c");
        if ("busy" in next) return;
        taken = next;
        text = readFileSync(leaseFile(c), "utf8");
      }]]);
      if (!all) return k > 0 ? problems : ["it never stopped"];
      if (taken && (!existsSync(leaseFile(c)) || readFileSync(leaseFile(c), "utf8") !== text)) problems.push(`${act} at ${k}`);
      (taken as Lease | null)?.release();
      l.release();
    }
  };
  const [a, c, oldA, oldC] = [await proc("new"), await proc("new"), await proc("old"), await proc("old")];
  for (const act of ["release", "heartbeat"] as const) {
    expect(run(a, c, act)).toEqual([]);
    expect(run(oldA, oldC, act)).not.toEqual([]);
  }
});

test("a process killed at any step of taking a lock leaves it to exactly one other", async () => {
  const [d, b, c] = [await proc("new"), await proc("new"), await proc("new")];
  let tried = 0;
  for (let k = 0; ; k++) {
    let killed = false;
    for (let j = 0; ; j++) {
      fresh();
      leaveDeadLease(b);
      stops.pids[d.who] = deadPid;
      let n = 0;
      killed = false;
      stops.at = (who) => {
        // Killed: nothing after this step happens, its clearing up included.
        if (who === d.who && n++ >= k) {
          killed = true;
          throw new Error("killed");
        }
      };
      try {
        d.lib.acquireLease(f(), ref, "run-d", { settleMs: 0 });
      } catch (e) {
        if (!killed) throw e;
      }
      stops.at = null;
      const h = new Holders();
      const all = interleave(b, () => void h.take(b, "run-b", 200), [[j, () => void h.take(c, "run-c", 5)]]);
      if (!all) break;
      tried++;
      expect(h.most === 1 && h.got[0]!.held(), `killed at ${k}, taken at ${j}: ${h.most} holders`).toBe(true);
      for (const l of [...h.got]) h.release(l);
    }
    if (!killed) break;
  }
  expect(tried).toBeGreaterThan(100);
});

/** B is killed holding the claim on a dead process's lock. Returns the claim's file. */
function leaveClaim(b: Proc): string {
  fresh();
  leaveDeadLease(b);
  let killed = false;
  stops.at = (who, op, paths) => {
    if (killed || (who === b.who && op === "rmSync" && paths === leaseFile(b))) {
      killed = true;
      throw new Error("killed");
    }
  };
  expect(() => b.lib.acquireLease(f(), ref, "run-killed", { settleMs: 0 })).toThrow("killed");
  stops.at = null;
  rmSync(`${leaseFile(b)}.reclaim`);
  return join(dirname(leaseFile(b)), locks().find((n) => n.endsWith(".gone"))!);
}

test("a claim that names nobody, as a power cut leaves it, blocks for 10 seconds and not for good", async () => {
  const [b, c] = [await proc("new"), await proc("new")];
  for (const text of ["", "{", "{}", "null"]) {
    const claim = leaveClaim(b);
    writeFileSync(claim, text);
    expect(c.lib.acquireLease(f(), ref, "run-c", { settleMs: 0 })).toHaveProperty("busy");
    // Ahead of the clock too: a computer can come back from a power cut with its clock behind.
    for (const at of [Date.now() - 11_000, Date.now() + 3_600_000]) {
      writeFileSync(claim, text);
      utimesSync(claim, new Date(at), new Date(at));
      if (at > Date.now()) leaveDeadLease(b);
      const l = c.lib.acquireLease(f(), ref, "run-c", { settleMs: 50 });
      expect(l, JSON.stringify(text)).not.toHaveProperty("busy");
      (l as Lease).release();
      expect(locks().filter((n) => n !== basename(claim))).toEqual([]);
    }
  }
});

test("claims that name nobody, one after another, are followed to the end: nothing asks for ever", async () => {
  const b = await proc("new");
  const key = (l: { runId: string; pid: number; host: string; startedAt: string }) => JSON.stringify([l.runId, l.pid, l.host, l.startedAt]);
  let claims = [leaveClaim(b)];
  for (const n of [2, 3, 4]) {
    for (const claim of claims) {
      writeFileSync(claim, "");
      utimesSync(claim, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    }
    // The next to clear it is killed too, holding a claim of its own. Counted, so that asking for ever fails instead of hanging.
    let ops = 0;
    let killed = false;
    stops.at = (who, op, paths) => {
      if (++ops > 2_000) throw new Error("it asks for ever");
      if (killed || (op === "rmSync" && paths === leaseFile(b))) {
        killed = true;
        throw new Error("killed");
      }
    };
    expect(() => b.lib.acquireLease(f(), ref, "run-killed", { settleMs: 0 })).toThrow("killed");
    ops = 0;
    killed = false;
    expect(b.lib.clearerOf(leaseFile(b), key(b.lib.readLease(f(), ref)!))).toMatchObject({ pid: process.pid });
    stops.at = null;
    rmSync(`${leaseFile(b)}.reclaim`);
    claims = locks().filter((x) => x.endsWith(".gone")).map((x) => join(dirname(leaseFile(b)), x));
    expect(claims).toHaveLength(n);
  }
  for (const claim of claims) writeFileSync(claim, "");
  for (const claim of claims) utimesSync(claim, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const l = b.lib.acquireLease(f(), ref, "run-c", { settleMs: 0 });
  expect(l).not.toHaveProperty("busy");
  (l as Lease).release();
  expect(locks()).toEqual([]);
});

test("a claim still being written names no process: not the dead run, and no command to end one", async () => {
  const b = await proc("new");
  writeFileSync(leaveClaim(b), "");
  const got = b.lib.acquireLease(f(), ref, "run-c", { settleMs: 0 });
  if (!("busy" in got)) throw new Error("it was not refused");
  const said = new PlayBusyError(ref, got.busy).message;
  expect(said).toContain("another gw process began to clear an earlier run's lock");
  expect(said).toContain("Wait 10 seconds, then run this again");
  expect(said).not.toMatch(/pid|kill|gw (stop|wait)/);
});

test("a claim is on disk before it has its name, so a power cut can't leave it empty", async () => {
  const b = await proc("new");
  fresh();
  leaveDeadLease(b);
  const ops: string[] = [];
  stops.at = (who, op, paths) => void (who === b.who && ops.push(`${op} ${paths}`));
  const l = b.lib.acquireLease(f(), ref, "run-b") as Lease;
  stops.at = null;
  l.release();
  const named = ops.findIndex((x) => /^linkSync .*\.gone$/.test(x));
  const opened = ops.slice(0, named).map((x) => x.startsWith("openSync")).lastIndexOf(true);
  expect(ops.slice(opened, named).map((x) => x.split(" ")[0])).toEqual(["openSync", "writeSync", "fsyncSync", "closeSync"]);
});

test("the twin's lock: a claim that names nobody blocks it for 10 seconds and not for good", async () => {
  const { withTwinLock } = await import("../src/clay/twin-store.ts");
  fresh();
  mkdirSync(root, { recursive: true });
  const lock = join(root, "twin.lock");
  const dead = `${deadPid}:dead`;
  writeFileSync(lock, dead);
  const claim = `${lock}.${createHash("sha256").update(dead).digest("hex").slice(0, 16)}.gone`;
  writeFileSync(claim, "");
  const old = new Date(Date.now() - 8_000);
  utimesSync(claim, old, old);
  const started = Date.now();
  expect(withTwinLock(lock, () => "ran")).toBe("ran");
  expect(Date.now() - started).toBeGreaterThan(1_000);
  expect(readdirSync(root)).toEqual([]);
});

test("the twin's lock: a call that gives up names the process that never finished clearing it", async () => {
  const { withTwinLock } = await import("../src/clay/twin-store.ts");
  const lib = await import("../src/core/lease.ts");
  fresh();
  mkdirSync(root, { recursive: true });
  const lock = join(root, "twin.lock");
  const dead = `${deadPid}:dead`;
  writeFileSync(lock, dead);
  const stuck = Bun.spawn(["sleep", "60"]);
  const now = spyOn(Date, "now");
  try {
    writeFileSync(`${lock}.${createHash("sha256").update(dead).digest("hex").slice(0, 16)}.gone`, JSON.stringify({ pid: stuck.pid, host: lib.hostName(), ...lib.identityFields(lib.bootId(), lib.procStartTime(stuck.pid)) }));
    let at = realNow();
    now.mockImplementation(() => (at += 1_000)); // the 20 seconds it waits, without waiting them
    expect(() => withTwinLock(lock, () => {})).toThrow(new RegExp(`pid ${stuck.pid} on .* hasn't finished.*kill -CONT ${stuck.pid} `));
  } finally {
    now.mockRestore();
    stuck.kill();
  }
});

test("a process suspended while it clears a lock is the one named, and each command in the message frees the play", async () => {
  const b = await proc("new");
  const t = tempFactory();
  try {
    createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
    root = t.f.root;
    for (const command of ["CONT", "9"]) {
      leaveDeadLease(b);
      const child = Bun.spawn([process.execPath, "-e", `
        const lock = ${JSON.stringify(leaseFile(b))};
        globalThis.gwStops = { pids: {}, at: (who, op, paths) => { if (op === "rmSync" && paths === lock && !globalThis.once) { globalThis.once = true; process.kill(process.pid, "SIGSTOP"); } } };
        const lib = await import(${JSON.stringify(join(dir, `lease-${b.who}.ts`))});
        const l = lib.acquireLease({ root: ${JSON.stringify(root)} }, ${JSON.stringify(ref)}, "run-suspended");
        if (!("busy" in l)) l.release();`], { stdout: "inherit", stderr: "inherit" });
      const state = () => Bun.spawnSync(["ps", "-o", "stat=", "-p", String(child.pid)]).stdout.toString().trim();
      for (const until = Date.now() + 20_000; !state().startsWith("T") && Date.now() < until; ) await Bun.sleep(20);
      const refusal = (act: () => unknown): string => {
        try {
          act();
        } catch (e) {
          expect(e).toBeInstanceOf(PlayBusyError);
          return (e as Error).message;
        }
        throw new Error("it was not refused");
      };
      // Suspended for over 10 seconds: its .reclaim file is another's to take by then, and only the claim still names it.
      const old = new Date(Date.now() - 11_000);
      utimesSync(`${leaseFile(b)}.reclaim`, old, old);
      for (const said of [refusal(() => withPlayLease(t.f, ref, () => {})), refusal(() => stopPlay(t.f, ref, { comment: "stuck", force: true }))]) {
        expect(said).toContain(`pid ${child.pid} on `);
        expect(said).not.toContain(String(deadPid));
        expect(said).not.toMatch(/gw (stop|wait)/);
        expect(said).toContain(`kill -${command} ${child.pid}`);
      }
      expect(Bun.spawnSync(["sh", "-c", `kill -${command} ${child.pid}`]).exitCode).toBe(0);
      await child.exited;
      expect(withPlayLease(t.f, ref, () => "ran")).toBe("ran");
    }
  } finally {
    t.cleanup();
  }
});

test("the twin's lock: a dead owner's is cleared without touching the one taken in between, in every order", async () => {
  const b = await proc("new");
  const c = await proc("new");
  const twinPath = join(dir, `twin-${b.who}.ts`);
  writeFileSync(twinPath, hook(readFileSync(join(SRC, "clay", "twin-store.ts"), "utf8"), b.who, join(SRC, "clay")).replace(`"${SRC}/core/lease.ts"`, `"./lease-${b.who}.ts"`));
  const twin = (await import(twinPath)) as Twin;
  const problems: string[] = [];
  let tried = 0;
  for (let k = 0; ; k++) {
    fresh();
    mkdirSync(root, { recursive: true });
    const lock = join(root, "twin.lock");
    const read = () => (existsSync(lock) ? readFileSync(lock, "utf8") : null);
    const dead = `${deadPid}:dead`;
    writeFileSync(lock, dead);
    const theirs = `${process.pid}:theirs`;
    let holding = false;
    let entered = false;
    const all = interleave(b, () => twin.withTwinLock(lock, () => {
      entered = true;
      if (holding) problems.push(`${k}: two processes held it`);
    }), [
      [k, () => {
        if (entered) return;
        if (read() === dead) c.lib.removeExactly(lock, dead, read);
        holding = c.lib.createExclusive(lock, theirs);
      }],
      [k + 12, () => {
        if (!holding) return;
        if (read() !== theirs) problems.push(`${k}: a live lock was removed`);
        holding = false;
        c.lib.removeExactly(lock, theirs, read);
      }],
    ]);
    if (!all && !holding) break;
    if (holding) problems.push(`${k}: finished while another held it`);
    tried++;
  }
  expect(tried).toBeGreaterThan(5);
  expect(problems).toEqual([]);
});

test("the twin's lock: a call that finishes leaves alone a lock that is no longer its own", async () => {
  const { withTwinLock } = await import("../src/clay/twin-store.ts");
  fresh();
  const lock = join(root, "twin.lock");
  withTwinLock(lock, () => writeFileSync(lock, `${process.pid}:another`));
  expect(readFileSync(lock, "utf8")).toBe(`${process.pid}:another`);
});

test("the twin's lock: a live call keeps it however long it takes", async () => {
  fresh();
  const lock = join(root, "twin.lock");
  const holder = Bun.spawn([process.execPath, "-e", `
    import { utimesSync } from "node:fs";
    import { withTwinLock, sleepSync } from "${join(SRC, "clay", "twin-store.ts")}";
    withTwinLock(process.argv[1], () => {
      const old = new Date(Date.now() - 120_000);
      utimesSync(process.argv[1], old, old);
      console.log("held");
      sleepSync(600);
    });`, lock], { stdout: "pipe" });
  await holder.stdout.getReader().read();
  const { withTwinLock } = await import("../src/clay/twin-store.ts");
  const started = Date.now();
  withTwinLock(lock, () => {});
  expect(Date.now() - started).toBeGreaterThan(300);
  expect(await holder.exited).toBe(0);
});

for (const [name, module] of [["run lock", "core/lease.ts"], ["twin's lock", "clay/twin-store.ts"]] as const) {
  test(`many processes on one ${name}: never two holders, and nothing lost`, async () => {
    fresh();
    const until = Date.now() + 2_500;
    const total = { took: 0, overlaps: 0 };
    const worker = async (crash: boolean) => {
      do {
        const p = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "lock-stress.ts"), join(SRC, module), root, String(until), ...(crash ? ["crash"] : [])], { stdout: "pipe", stderr: "inherit" });
        const said = JSON.parse(await new Response(p.stdout).text()) as typeof total;
        total.took += said.took;
        total.overlaps += said.overlaps;
      } while (crash && Date.now() < until);
    };
    await Promise.all([false, false, false, false, true, true].map(worker));
    expect(total.took).toBeGreaterThan(20);
    expect(total.overlaps).toBe(0);
    expect(Number(readFileSync(join(root, "count"), "utf8"))).toBe(total.took);
  });
}
