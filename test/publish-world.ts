import { afterAll, afterEach, expect } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { pausePlay } from "../src/core/pause.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, factoryAt, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

/** A play at Publish with somebody else at work in the same Clay, and a person who does what gw says (ORCHID-794). */

export const KINDS = ["workflow", "function", "routine"] as const;
export type Kind = (typeof KINDS)[number];
const ID = { workflow: "p-01", function: "function-01", routine: "routine-01" };
export const SCENARIO = { workflow: "lookalikes", function: "function", routine: "routine" };
export const EDITED = "Edited by hand";
export const EVERY_5_MINUTES = { frequency: "minutes", interval: 5 };

const realExec = ClayTwin.prototype.exec;
const clean: (() => void)[] = [];
const bases = new Map<Kind, TempFactory>();
/** Called once by each test file that uses this one: bun runs a hook only for the file that registers it. */
export function tidyAfterwards(): void {
  afterEach(() => {
    ClayTwin.prototype.exec = realExec;
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
    delete process.env.GW_SCENARIO;
    for (const c of clean.splice(0)) c();
  });
  afterAll(() => {
    for (const x of bases.values()) x.cleanup();
    bases.clear();
  });
}

const accept = (kind: Kind) => (kind === "workflow" ? { acceptUnverified: "The sample has no holdout data", ackNoStandards: true } : { acceptUnverified: "Fixture holdout is unverified" });

/** A play of this kind with Gate B just approved, copied from one that ran once. */
export async function approved(kind: Kind): Promise<Factory> {
  process.env.GW_SCENARIO = SCENARIO[kind];
  const ref = { client: "acme", id: ID[kind] };
  if (!bases.has(kind)) {
    const t = kind === "workflow" ? await factoryAt("gate_b") : tempFactory({ gold: true });
    bases.set(kind, t);
    if (kind !== "workflow") {
      writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
      createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: ref.id });
      await advance(t.f, ref, { runner: new ScriptedRunner(kind) });
      decideShown(t.f, ref, { gate: "A", decision: "approved" });
      expect(await advance(t.f, ref, { runner: new ScriptedRunner(kind) })).toMatchObject({ stage: "gate_b", status: "gate" });
    }
    decideShown(t.f, ref, { gate: "B", decision: "approved", ...accept(kind) });
  }
  return copyOf(bases.get(kind)!.f.root);
}

export function copyOf(root: string): Factory {
  const to = mkdtempSync(join(tmpdir(), "gw-test-"));
  clean.push(() => rmSync(to, { recursive: true, force: true }));
  cpSync(root, to, { recursive: true });
  return loadFactory(to);
}

/** What one play goes through: the twin with somebody else at work in it, and a person who does what gw says. */
export class World {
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
  /** Settings only: Clay takes no snapshot of either. The trigger's waits for a publish, the workflow's applies at once. */
  schedule() {
    const t = this.state((s) => s.workflows[this.wf]?.triggers[0]);
    if (t) this.clay("workflows", "triggers", "update", t.id, "--input", JSON.stringify({ scheduleConfig: EVERY_5_MINUTES }));
  }
  failure() {
    if (this.state((s) => s.workflows[this.wf])) this.clay("workflows", "update", this.wf, "--on-node-failure", "continue");
  }
  scheduleLive() {
    this.schedule();
    this.publish();
  }
  /** Somebody changes the function Publish made, and publishes that. */
  editFunction() {
    const fn = this.functions()[0];
    if (!fn) return;
    this.state((s) => (s.workflows[fn].nodes[0].description = EDITED), true);
    const node = this.state((s) => s.workflows[fn].nodes[0].id);
    this.clay("workflows", "nodes", "update", fn, node, "--input", JSON.stringify({ description: EDITED }));
    this.clay("workflows", "publish", fn);
  }
  /** A version from before the tested draft is live, as after a restore in Clay. */
  olderLive() {
    this.state((s) => {
      const w = s.workflows[this.wf];
      const old = w.snapshots.at(-1).id;
      w.publishedSnapshotId = old;
      w.publishedGraphs[old] = structuredClone({ nodes: w.nodes, triggers: w.triggers.map((t: any) => ({ ...t, status: "live", testRows: [] })) });
      for (const t of w.triggers) t.status = "live";
      w.versionLog.unshift({ id: old, number: 1, publishedAt: new Date().toISOString() });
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
  /** The change came after gw had read what it compares, so the record is of what was live then. */
  changedAfter = false;
  /** What is on record as approved and live holds nothing anybody edited since the approval. */
  checkRecord() {
    if (!this.published() || this.approvedAgain) return;
    const rec = JSON.parse(readFileSync(join(playDir(this.f, this.ref), "published.json"), "utf8"));
    const id = rec.functionId ?? rec.workflowId;
    const graph = this.state((s) => s.workflows[id]?.publishedGraphs[rec.publishedSnapshotId]);
    if (graph) expect(JSON.stringify(graph)).not.toContain(EDITED);
    if (graph && !this.changedAfter) expect(JSON.stringify(graph)).not.toContain(JSON.stringify(EVERY_5_MINUTES));
    if (!this.changedAfter) expect(this.state((s) => s.workflows[this.wf]?.onNodeFailure ?? null)).toBe(null);
  }

  /** Runs what gw prints, as printed, until the play ends. Before each, the person does in Clay what the message says. */
  async follow(limit = 12): Promise<{ end: "done" | "stopped"; ran: string[] }> {
    const ran: string[] = [];
    for (let i = 0; i < limit; i++) {
      const play = this.play;
      if (play.status === "done" || play.stage === "document") return { end: "done", ran };
      if (play.status === "stopped") return { end: "stopped", ran };
      let n = nextStep(this.f, play);
      if (n.action !== "pause" && /[Uu]npublish it/.test(play.statusMessage ?? "")) this.unpublish();
      if (/[Dd]elete it in Clay/.test(play.statusMessage ?? "") && n.action === "retry") this.state((s) => this.functions().forEach((id) => delete s.workflows[id]), true);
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
      else if (command === "pause") await pausePlay(this.f, this.ref);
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

export const LOST = { exitCode: 81, stdout: "", stderr: JSON.stringify({ error: { code: "timeout", message: "timed out" } }) };
export const sends = (args: string[]) => /^(workflows publish|workflows groups publish-as-function|routines create|workflows nodes update)/.test(args.join(" "));

/** The calls one undisturbed Publish makes. */
export async function undisturbed(kind: Kind): Promise<string[]> {
  const w = new World(await approved(kind), kind);
  w.watching = true;
  await w.run();
  w.watching = false;
  expect(w.play.stage === "document" || w.play.status === "done").toBe(true);
  expect(w.made).toBe(1);
  return w.calls;
}

/** The factory as a kill at this moment leaves it: nothing after it is written, and the process that wrote it is gone. */
export function killedCopy(root: string): Factory {
  const f = copyOf(root);
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (e !== "state.json" && (/\.(json|jsonl|lock)$/.test(e) || !e.includes("."))) {
        const text = readFileSync(p, "utf8");
        const gone = (x: string) => x.replaceAll(new RegExp(`"pid": ?${process.pid}\\b`, "g"), '"pid":4194303');
        // The ledger is only added to: what was written before the kill stays as it is, but for the call it cut off.
        const ids = e === "ledger.jsonl" ? text.split("\n").flatMap((l) => /"callId":"([^"]+)"/.exec(l)?.[1] ?? []) : [];
        const dead = e === "ledger.jsonl" ? text.split("\n").map((l) => (ids.filter((id) => l.includes(`"callId":"${id}"`)).length === 1 ? gone(l) : l)).join("\n") : gone(text);
        if (dead !== text) writeFileSync(p, dead);
      }
    }
  };
  walk(f.root);
  return f;
}

export const normal = (s: string) => s.replace(/\b(\w+?)_(twin|demo)\w*/g, "$1").replace(/[0-9a-f-]{36}|\d{4}-\d\d-\d\d|\d\d:\d\d/g, "#").replace(/\d+/g, "#");

/**
 * Something happens in Clay before or after every call Publish makes, and then the command gw prints is run, as printed,
 * until the play ends. `compared`: the last read gw compares this kind of change with.
 */
export async function eventAtEveryCall(kind: Kind, event: "edit" | "publish" | "remove" | "schedule" | "scheduleLive" | "failure" | "editFunction", compared?: RegExp, part: [number, number] = [0, 1]): Promise<void> {
  const calls = await undisturbed(kind);
  const followed = new Map<string, string>();
  for (let at = 0; at <= calls.length; at++) {
    if (at % part[1] !== part[0]) continue;
    const w = new World(await approved(kind), kind);
    const tests = w.tests();
    w.onCall = (n, _args, run) => {
      if (n === at) w[event]();
      return run();
    };
    w.watching = true;
    await w.run();
    w.watching = false;
    const last = compared ? w.calls.map((c) => compared.test(c)).lastIndexOf(true) : -1;
    // Without that read nothing was compared, so whatever is on record has to hold.
    w.changedAfter = last >= 0 && at > last;
    if (at === calls.length) w[event]();
    const where = `${event} before call ${at} (${calls[at] ?? "none"})`;
    w.checkRecord();
    if (event === "editFunction" && !w.changedAfter && w.functions().length && JSON.stringify(w.state((s) => s.workflows[w.functions()[0]!])).includes(EDITED)) expect({ where, status: w.play.status }).toEqual({ where, status: "blocked" });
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
}
