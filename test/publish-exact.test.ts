import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, factoryAt, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

/**
 * ORCHID-794: Publish puts live only what was approved, once, and always offers a way on. Something happens before and
 * after every Clay call Publish makes, for each kind of play, and then the command gw prints is run, as printed, until
 * the play ends.
 */

const KINDS = ["workflow", "function", "routine"] as const;
type Kind = (typeof KINDS)[number];
const ID = { workflow: "p-01", function: "function-01", routine: "routine-01" };
const SCENARIO = { workflow: "lookalikes", function: "function", routine: "routine" };
const EDITED = "Edited by hand";

const realExec = ClayTwin.prototype.exec;
const clean: (() => void)[] = [];
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  delete process.env.GW_SCENARIO;
  for (const c of clean.splice(0)) c();
});
const bases = new Map<Kind, TempFactory>();
afterAll(() => {
  for (const b of bases.values()) b.cleanup();
});

const accept = (kind: Kind) => (kind === "workflow" ? { acceptUnverified: "The sample has no holdout data", ackNoStandards: true } : { acceptUnverified: "Fixture holdout is unverified" });

/** A play of this kind with Gate B just approved, copied from one that ran once. */
async function approved(kind: Kind): Promise<Factory> {
  process.env.GW_SCENARIO = SCENARIO[kind];
  const ref = { client: "acme", id: ID[kind] };
  if (!bases.has(kind)) {
    const t = kind === "workflow" ? await factoryAt("gate_b") : tempFactory({ gold: true });
    bases.set(kind, t);
    if (kind !== "workflow") {
      writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
      createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: ref.id });
      await advance(t.f, ref, { runner: new ScriptedRunner(kind) });
      decideGate(t.f, ref, { gate: "A", decision: "approved" });
      expect(await advance(t.f, ref, { runner: new ScriptedRunner(kind) })).toMatchObject({ stage: "gate_b", status: "gate" });
    }
    decideShown(t.f, ref, { gate: "B", decision: "approved", ...accept(kind) });
  }
  return copyOf(bases.get(kind)!.f.root);
}

function copyOf(root: string): Factory {
  const to = mkdtempSync(join(tmpdir(), "gw-test-"));
  clean.push(() => rmSync(to, { recursive: true, force: true }));
  cpSync(root, to, { recursive: true });
  return loadFactory(to);
}

/** What one play goes through: the twin with somebody else at work in it, and a person who does what gw says. */
class World {
  /** The Clay calls of the Publish under test, in order. */
  calls: string[] = [];
  /** Versions and functions gw itself put live. */
  made = 0;
  watching = false;
  onCall?: (n: number, args: string[], run: () => ReturnType<typeof realExec>) => ReturnType<typeof realExec>;

  constructor(public f: Factory, readonly kind: Kind) {
    const world = this;
    ClayTwin.prototype.exec = function (args, cwd, scenario) {
      const run = () => {
        const before = world.live();
        const r = realExec.call(this, args, cwd, scenario);
        if (world.live() > before) world.made++;
        return r;
      };
      if (!world.watching) return run();
      world.calls.push(args.join(" "));
      return world.onCall ? world.onCall(world.calls.length - 1, args, run) : run();
    };
  }
  get ref() {
    return { client: "acme", id: ID[this.kind] };
  }
  get play() {
    return loadPlay(this.f, this.ref);
  }
  get wf() {
    return snapshotOf(this.f, this.play)!.workflowId;
  }
  /** Reads and changes the twin's own state, as somebody in Clay does. */
  state<T>(use: (s: { workflows: Record<string, any>; runs: Record<string, { workflowId: string }> }) => T, save = false): T {
    const twin = new ClayTwin(this.f.root) as any;
    const s = twin.load();
    const r = use(s);
    if (save) twin.save(s);
    return r;
  }
  clay(...args: string[]) {
    const r = realExec.call(new ClayTwin(this.f.root), args, this.f.root)!;
    if (r.exitCode) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  }
  /** Every version of a workflow and every function that ever went live. */
  live(): number {
    return this.state((s) => Object.values(s.workflows).reduce((n, w) => n + (w.versions ?? 0), 0));
  }
  /** A change to a step golive.md doesn't name, which Build has no reason to keep. */
  edit() {
    const node = this.state((s) => s.workflows[this.wf]?.nodes.find((n: any) => n.nodeType === "code"));
    if (node) this.clay("workflows", "nodes", "update", this.wf, node.id, "--input", JSON.stringify({ description: EDITED }));
  }
  publish() {
    if (this.state((s) => s.workflows[this.wf])) this.clay("workflows", "publish", this.wf);
  }
  remove() {
    this.state((s) => {
      const { wf } = this;
      delete s.workflows[wf];
      for (const [id, run] of Object.entries(s.runs)) if (run.workflowId === wf) delete s.runs[id];
    }, true);
  }
  unpublish() {
    this.state((s) => s.workflows[this.wf] && (s.workflows[this.wf].publishedSnapshotId = null), true);
  }
  functions(): string[] {
    return this.state((s) => Object.values(s.workflows).filter((w) => w.type === "subworkflow").map((w) => w.id));
  }
  run = () => advance(this.f, this.ref, { runner: new ScriptedRunner(SCENARIO[this.kind]), maxSteps: 1 });
  tests = () => readLedger(this.f, "acme").calls.filter((c) => c.args.join(" ").startsWith("workflows test-data run") && c.exitCode === 0).length;
  published = () => existsSync(join(playDir(this.f, this.ref), "published.json"));

  /** The person approved Gate B again, so what Build kept of an edit is approved now. */
  approvedAgain = false;
  /** What is on record as approved and live holds nothing anybody edited since the approval. */
  checkRecord() {
    if (!this.published() || this.approvedAgain) return;
    const rec = JSON.parse(readFileSync(join(playDir(this.f, this.ref), "published.json"), "utf8"));
    const id = rec.functionId ?? rec.workflowId;
    const graph = this.state((s) => s.workflows[id]?.publishedGraphs[rec.publishedSnapshotId]);
    if (graph) expect(JSON.stringify(graph)).not.toContain(EDITED);
  }

  /** Runs what gw prints, as printed, until the play ends. Before each, the person does in Clay what the message says. */
  async follow(limit = 9): Promise<{ end: "done" | "stopped"; ran: string[] }> {
    const ran: string[] = [];
    for (let i = 0; i < limit; i++) {
      const play = this.play;
      if (play.status === "done" || play.stage === "document") return { end: "done", ran };
      if (play.status === "stopped") return { end: "stopped", ran };
      if (/[Uu]npublish it/.test(play.statusMessage ?? "")) this.unpublish();
      let n = nextStep(this.f, play);
      // They look first: a call whose work is there is not recorded as one that didn't happen.
      const landed = this.kind === "workflow" ? this.state((s) => Boolean(s.workflows[this.wf]?.publishedSnapshotId)) : this.functions().length > 0;
      if (n.action === "resolve_call" && landed && this.state((s) => s.workflows[this.wf])) n = n.alternatives!.find((a) => a.action === "retry")!;
      if (!n.command) throw new Error(`no command: ${n.reason}`);
      const words = [...n.command.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!).map((w) => w.replace(/^<.*>$/, "I looked at it in Clay: build the tested draft again"));
      ran.push(words.slice(1).filter((w) => !w.includes("acme")).slice(0, 3).join(" "));
      const comment = words[words.indexOf("--comment") + 1]!;
      const [, command] = words;
      if (command === "retry") resetForRetry(this.f, this.ref);
      else if (command === "reopen") reopenGate(this.f, this.ref, { gate: words[words.indexOf("--gate") + 1] as "B", comment });
      else if (command === "client") resolveInterruptedCall(this.f, "acme", words[4]!, landed ? "happened" : (words[5] as "did-not-happen"), { by: "dana" });
      else if (command === "stop") stopPlay(this.f, this.ref, { comment });
      else if (command === "approve") {
        if (words[words.indexOf("--gate") + 1] === "A") decideShown(this.f, this.ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
        else {
          decideShown(this.f, this.ref, { gate: "B", decision: "approved", ...accept(this.kind) });
          this.approvedAgain = true;
        }
      }
      else if (command !== "run") throw new Error(`what is ${n.command}?`);
      if (["retry", "reopen", "run", "approve"].includes(command!)) {
        do await this.run();
        while (this.play.status === "ready" && !this.play.wait && this.play.stage !== "document");
      }
      this.checkRecord();
    }
    throw new Error(`still at ${this.play.stage} · ${this.play.status} after ${ran.join(" → ")}: ${this.play.statusMessage}`);
  }
}

const LOST = { exitCode: 81, stdout: "", stderr: JSON.stringify({ error: { code: "timeout", message: "timed out" } }) };
const sends = (args: string[]) => /^(workflows publish|workflows groups publish-as-function|routines create|workflows nodes update)/.test(args.join(" "));

/** The calls one undisturbed Publish makes. */
async function undisturbed(kind: Kind): Promise<string[]> {
  const w = new World(await approved(kind), kind);
  w.watching = true;
  await w.run();
  w.watching = false;
  expect(w.play.stage === "document" || w.play.status === "done").toBe(true);
  expect(w.made).toBe(1);
  return w.calls;
}

/** The factory as a kill at this moment leaves it: nothing after it is written, and the process that wrote it is gone. */
function killedCopy(root: string): Factory {
  const f = copyOf(root);
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (e !== "state.json" && (/\.(json|jsonl|lock)$/.test(e) || !e.includes("."))) {
        const text = readFileSync(p, "utf8");
        if (text.includes(`"pid":${process.pid}`) || text.includes(`"pid": ${process.pid}`)) writeFileSync(p, text.replaceAll(new RegExp(`"pid": ?${process.pid}\\b`, "g"), '"pid":4194303'));
      }
    }
  };
  walk(f.root);
  return f;
}

const normal = (s: string) => s.replace(/\b(\w+?)_(twin|demo)\w*/g, "$1").replace(/[0-9a-f-]{36}|\d{4}-\d\d-\d\d|\d\d:\d\d/g, "#").replace(/\d+/g, "#");

for (const kind of KINDS) {
  describe(kind, () => {
    for (const event of ["edit", "publish", "remove"] as const) {
      test(`${event} in Clay before or after any call: only what was approved is on record as live, once, and the printed commands end the play`, async () => {
        const calls = await undisturbed(kind);
        const followed = new Map<string, string>();
        for (let at = 0; at <= calls.length; at++) {
          const w = new World(await approved(kind), kind);
          const tests = w.tests();
          w.onCall = (n, _args, run) => {
            if (n === at) w[event]();
            return run();
          };
          w.watching = true;
          await w.run();
          w.watching = false;
          if (at === calls.length) w[event]();
          const where = `${event} before call ${at} (${calls[at] ?? "none"})`;
          w.checkRecord();
          expect({ where, made: w.made <= 1, tests: w.tests() }).toEqual({ where, made: true, tests });
          const stop = w.play;
          const sent = calls.findIndex((c) => /publish/.test(c) && sends(c.split(" ")));
          const key = `${at <= sent} ${stop.stage} ${stop.status} ${normal(stop.statusMessage ?? "")}`;
          if (followed.has(key)) continue;
          const { end, ran } = await w.follow().catch((e: Error) => {
            throw new Error(`${where}: ${e.message}`);
          });
          followed.set(key, `${end}: ${ran.join(" → ")}`);
          expect({ where, functions: w.functions().length <= 1 }).toEqual({ where, functions: true });
        }
      }, 300_000);
    }

    test("any answer lost, or gw killed, before or after any call: published once, with the tests that were paid for", async () => {
      const calls = await undisturbed(kind);
      const followed = new Set<string>();
      for (let at = 0; at < calls.length; at++) {
        for (const how of ["lost", "killed"] as const) {
          for (const reached of sends(calls[at]!.split(" ")) ? [true, false] : [false]) {
            const w = new World(await approved(kind), kind);
            const tests = w.tests();
            let killed: Factory | undefined;
            w.onCall = (n, _args, run) => {
              if (n !== at) return run();
              if (reached) run();
              if (how === "lost") return LOST;
              killed = killedCopy(w.f.root);
              throw new Error("killed");
            };
            w.watching = true;
            await w.run();
            w.watching = false;
            if (killed) w.f = killed;
            const where = `${how} ${reached ? "after" : "before"} it reached Clay: call ${at} (${calls[at]})`;
            w.checkRecord();
            const stop = w.play;
            const key = `${how} ${reached} ${sends(calls[at]!.split(" ")) ? at : ""} ${normal(stop.statusMessage ?? "")}`;
            if (followed.has(key)) continue;
            followed.add(key);
            const { end } = await w.follow().catch((e: Error) => {
              throw new Error(`${where}: ${e.message}`);
            });
            expect({ where, end, made: w.made, tests: w.tests() }).toEqual({ where, end: "done", made: 1, tests });
          }
        }
      }
    }, 300_000);
  });
}

/** Runs a command as printed, in a shell, with this checkout's gw. */
function shell(f: Factory, kind: Kind, command: string) {
  const gw = `bun ${join(import.meta.dir, "..", "src", "cli", "main.ts")} `;
  const r = Bun.spawnSync(["sh", "-c", command.replaceAll(/(^|&& )gw /g, `$1${gw}`)], { cwd: f.root, env: { ...process.env, HOME: f.root, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_SCENARIO: SCENARIO[kind], GW_NO_UPDATE_CHECK: "1" } });
  return `${r.stdout}${r.stderr}`;
}

test("the commands work as printed, in a shell: a conversion that never arrived is answered, sent once and finished", async () => {
  const w = new World(await approved("function"), "function");
  w.watching = true;
  w.onCall = (_n, args, run) => (args.includes("publish-as-function") ? LOST : run());
  await w.run();
  w.watching = false;
  const tests = w.tests();
  const ask = nextStep(w.f, w.play).command!;
  expect(ask).toMatch(/^gw client resolve-call acme \S+ did-not-happen$/);
  expect(shell(w.f, "function", ask)).toContain("as did-not-happen");
  const again = nextStep(w.f, w.play).command!;
  expect(again).toBe("gw retry acme/function-01");
  shell(w.f, "function", again);
  expect(w.play).toMatchObject({ stage: "publish", status: "done" });
  expect({ functions: w.functions().length, tests: w.tests() }).toEqual({ functions: 1, tests });
}, 60_000);

test("a version live that Gate B didn't approve: gw reopen says why it can't yet, and works once the person has unpublished it", async () => {
  const w = new World(await approved("workflow"), "workflow");
  w.watching = true;
  w.onCall = (_n, args, run) => {
    if (args.slice(0, 2).join(" ") === "workflows publish") w.edit();
    return run();
  };
  await w.run();
  w.watching = false;
  expect(w.play).toMatchObject({ stage: "publish", status: "blocked" });
  expect(w.published()).toBe(false);
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "retry", command: "gw retry acme/p-01", needsHuman: true, reason: expect.stringContaining("Only the user can unpublish it, in Clay") });
  const reopen = () => reopenGate(w.f, w.ref, { gate: "B", comment: "Somebody edited the draft in Clay: set the description back" });
  expect(reopen).toThrow("is live in Clay at snapshot");
  w.unpublish();
  // Clay accepted the publish and it was seen live, so nobody is asked what became of it.
  expect(reopen).not.toThrow();
}, 60_000);

test("an edit while Clay holds the publish for approval isn't approved with it", async () => {
  const w = new World(await approved("workflow"), "workflow");
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  try {
    w.watching = true;
    w.onCall = (_n, args, run) => {
      const r = run();
      if (args.slice(0, 2).join(" ") === "workflows publish") w.edit();
      return r;
    };
    await w.run();
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(w.calls.some((c) => c.startsWith("approvals approve"))).toBe(false);
  expect(w.play.statusMessage).toContain("gw didn't approve it");
  expect(w.made).toBe(0);
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "retry", command: "gw retry acme/p-01", needsHuman: true, reason: expect.stringContaining("has to be denied") });
}, 60_000);
