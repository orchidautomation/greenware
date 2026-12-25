/**
 * gw is killed at every write it makes in both gates, in Clarify and in Publish (ORCHID-766). Whichever write it was,
 * the command `gw` then suggests moves the play on, nothing the person said is asked for again once it is on record,
 * and nothing is published twice. The kill is simulated in this process (kill.ts), so the whole sweep stays fast.
 */
import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killedAt, sentToClay } from "./kill.ts";
import { carryOn } from "../src/cli/drive.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, loadApproval, NEEDS_RULING, reopenGate } from "../src/core/gates.ts";
import { inspectRun } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { goesOn } from "../src/core/pick-up.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, openQuestions } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { tempFactory } from "./helpers.ts";

const runner = new ScriptedRunner("lookalikes");
const ref: PlayRef = { client: "acme", id: "p-01" };
const made: string[] = [];
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

function copy(from: string): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-kill-"));
  made.push(root);
  cpSync(from, root, { recursive: true });
  return loadFactory(root);
}

type Point = "clarify" | "answers" | "plan" | "gateA" | "audit" | "gateB" | "publish";
const QUESTION = "# Needs ruling\n\n1. Keep the EU rows? Recommended: keep them.\n";
const A = { gate: "A", decision: "approved", comment: "1: keep them" } as const;
const B = { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true } as const;

/** One play, driven once from the idea to Publish, copied at every point a sweep starts from. */
const points = (async () => {
  const t = tempFactory({ gold: true });
  made.push(t.f.root);
  const at = {} as Record<Point, string>;
  const keep = (p: Point) => void (at[p] = copy(t.f.root).root);
  const until = async (done: (p: PlayState) => boolean) => {
    for (let i = 0; i < 12 && !done(loadPlay(t.f, ref)); i++) await advance(t.f, ref, { runner, maxSteps: 1 });
    expect(done(loadPlay(t.f, ref))).toBe(true);
  };
  createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: ref.id });
  await until((p) => p.stage === "clarify");
  keep("clarify");
  await until((p) => p.status === "waiting_human");
  keep("answers");
  acceptAllDefaults(t.f, ref);
  await until((p) => p.stage === "plan");
  keep("plan");
  await until((p) => p.stage === "gate_a" && p.status === "gate");
  writeFileSync(join(playDir(t.f, ref), NEEDS_RULING), QUESTION);
  keep("gateA");
  decideGate(t.f, ref, A);
  await until((p) => p.stage === "audit");
  keep("audit");
  await until((p) => p.stage === "gate_b" && p.status === "gate");
  keep("gateB");
  decideGate(t.f, ref, B);
  keep("publish");
  return at;
})();

/** What the person or their agent types for the suggested command, done through the function the command calls. Returns its verb. `named`: the stage they sent it back to, which they add when the suggestion asks for it. */
async function take(f: Factory, named?: string): Promise<string> {
  const play = loadPlay(f, ref);
  const next = nextStep(f, play);
  const verb = /^gw (\w+)/.exec(next.command ?? "")?.[1] ?? "nothing";
  const words = /--comment ("|')([\s\S]+?)\1/.exec(next.command ?? "")?.[2];
  const to = /--to (\w+)/.exec(next.command ?? "")?.[1];
  const gate = /--gate ([AB])/.exec(next.command ?? "")?.[1] as "A" | "B";
  if (verb === "run") {
    // The rule `gw run` goes by (carryOn): anything else only prints where the play is.
    expect(goesOn(f, play) || inspectRun(f, play).state === "stale").toBe(true);
    // One stage at a time, so a sweep sees where the play lands: finishing what a kill cut short is a step of its own.
    await advance(f, ref, { runner, maxSteps: goesOn(f, play) && play.status !== "ready" ? 0 : 1 });
  } else if (verb === "retry") resetForRetry(f, ref);
  else if (verb === "questions") acceptAllDefaults(f, ref);
  else if (verb === "approve") decideGate(f, ref, gate === "A" ? A : B);
  else if (verb === "reject") decideGate(f, ref, { gate, decision: "rejected", comment: words, to: to ?? (next.reason.includes("Add --to") ? named : undefined) });
  else if (verb === "reopen") reopenGate(f, ref, { gate, comment: words! });
  return verb;
}

interface Sweep {
  from: Point;
  step: (f: Factory) => unknown;
  /** Where the play is headed. */
  done: (p: PlayState, f: Factory) => boolean;
  /** Checked on the play as the kill left it, with the writes that were made. */
  killed?: (f: Factory, wrote: string[]) => void;
  /** Checked once the play got there, with the commands it took. */
  after?: (f: Factory, took: string[], wrote: string[]) => void;
  /** The stage a rejection named. */
  named?: string;
  /** A play made ready for the step, on top of the point. */
  prepare?: (f: Factory) => void;
}

async function sweep(s: Sweep): Promise<void> {
  const base = (await points)[s.from];
  let kills = 0;
  for (let n = 1; ; n++) {
    const f = copy(base);
    s.prepare?.(f);
    const { killed, wrote } = await killedAt(f, ref, n, () => s.step(f));
    if (killed) s.killed?.(f, wrote);
    const took: string[] = [];
    while (!s.done(loadPlay(f, ref), f)) {
      if (took.length === 5) throw new Error(`killed at write ${n} (after ${wrote.at(-1)}), the play is at ${loadPlay(f, ref).stage} · ${loadPlay(f, ref).status} after: ${took.join(", ")}`);
      try {
        took.push(await take(f, s.named));
      } catch (e) {
        throw new Error(`killed at write ${n} (after ${wrote.at(-1)}), the suggested command failed: ${(e as Error).message}`);
      }
    }
    s.after?.(f, took, wrote);
    rmSync(f.root, { recursive: true, force: true });
    if (!killed) break;
    kills++;
  }
  // A sweep that counted no write would pass whatever the code does.
  expect(kills).toBeGreaterThan(3);
}

const events = (f: Factory, type: string) => readEvents(f, ref).filter((e) => e.type === type);
const past = (stage: string) => (p: PlayState) => p.stage === stage && p.status === "ready";

/** A kill before the rejection was on record: the gate still asks, and the person says it again. */
function sayAgain(f: Factory, gate: "A" | "B", reject: () => unknown): void {
  if (loadPlay(f, ref).status !== "gate" || loadApproval(f, ref, gate)?.decision === "rejected") return;
  expect(nextStep(f, loadPlay(f, ref)).command).toStartWith(`gw approve acme/p-01 --gate ${gate}`);
  reject();
}

test("approving Gate A", async () => {
  await sweep({
    from: "gateA",
    step: (f) => decideGate(f, ref, A),
    done: past("build"),
    after: (f, took, wrote) => {
      // Once the approval is on record, the person isn't asked for it again.
      if (wrote.includes("approvals/A.json")) expect(took).not.toContain("approve");
      expect(events(f, "gate.decided")).toHaveLength(1);
      expect(readdirSync(join(playDir(f, ref), "feedback")).filter((x) => x.startsWith("gate-A-rulings-"))).toHaveLength(1);
      const names = (JSON.parse(readFileSync(join(f.root, ".greenware", "twin", "state.json"), "utf8")).audiences as { name: string }[]).map((x) => x.name);
      expect(new Set(names).size).toBe(names.length);
    },
  });
}, 60_000);

test("rejecting Gate A", async () => {
  const reject = (f: Factory) => decideGate(f, ref, { gate: "A", decision: "rejected", comment: "use the last 30 days instead", to: "spec" });
  await sweep({
    from: "gateA",
    step: reject,
    named: "spec",
    done: past("spec"),
    killed: (f) => {
      // Until the play has moved, the gate still asks everything it asked.
      if (loadPlay(f, ref).stage === "gate_a") expect(existsSync(join(playDir(f, ref), NEEDS_RULING))).toBe(true);
      sayAgain(f, "A", () => reject(f));
    },
    after: (f) => expect(loadApproval(f, ref, "A")?.comment).toBe("use the last 30 days instead"),
  });
}, 60_000);

test("approving and rejecting Gate B", async () => {
  await sweep({
    from: "gateB",
    step: (f) => decideGate(f, ref, B),
    done: past("publish"),
    after: (f, took, wrote) => {
      if (wrote.includes("approvals/B.json")) expect(took).not.toContain("approve");
      expect(events(f, "gate.decided").filter((e) => e.data.gate === "B")).toHaveLength(1);
    },
  });
  const reject = (f: Factory) => decideGate(f, ref, { gate: "B", decision: "rejected", comment: "cap the seeds at 10" });
  await sweep({ from: "gateB", step: reject, done: past("build"), killed: (f) => sayAgain(f, "B", () => reject(f)) });
}, 60_000);

test("reopening Gate A", async () => {
  await sweep({
    from: "audit",
    prepare: (f) => void savePlay(f, { ...loadPlay(f, ref), status: "blocked", statusMessage: "Audit: stopped" }),
    step: (f) => reopenGate(f, ref, { gate: "A", comment: "use the last 30 days instead" }),
    done: (p, f) => p.stage === "plan" && p.status === "ready" && loadApproval(f, ref, "A")?.decision === "rejected",
    // Before the reopening is on record there is nothing to suggest but going on, so the person reopens again.
    killed: (f) => void (loadApproval(f, ref, "A")?.decision === "approved" && reopenGate(f, ref, { gate: "A", comment: "use the last 30 days instead" })),
  });
}, 60_000);

test("answering Clarify", async () => {
  const next = (p: PlayState) => p.stage === "research" && p.status === "ready";
  await sweep({
    from: "answers",
    step: (f) => acceptAllDefaults(f, ref),
    done: next,
    after: (f, took, wrote) => {
      if (wrote.includes("p-01/questions.json")) expect(took).not.toContain("questions");
      expect(readFileSync(join(playDir(f, ref), "questions.md"), "utf8")).not.toContain("OPEN");
    },
  });
}, 60_000);

test("Clarify asking, and counting its rounds", async () => {
  await sweep({
    from: "clarify",
    step: (f) => advance(f, ref, { runner, maxSteps: 1 }),
    done: (p) => p.status === "waiting_human",
    after: (f) => {
      expect(loadPlay(f, ref).clarifyRounds).toBe(1);
      expect(openQuestions(loadQuestions(f, ref)).length).toBeGreaterThan(0);
    },
  });
}, 60_000);

for (const [from, gate, says] of [["plan", "A", "live counts: source audseg_closedwon45d: 3 records"], ["audit", "B", "approve publishing"]] as const) {
  test(`getting to Gate ${gate}`, async () => {
    await sweep({
      from,
      step: (f) => advance(f, ref, { runner, maxSteps: 1 }),
      done: (p) => p.stage === (gate === "A" ? "gate_a" : "gate_b") && p.status === "gate",
      after: (f) => expect(loadPlay(f, ref).statusMessage).toContain(says),
    });
  }, 120_000);
}

test("publishing: never twice", async () => {
  let before = 0;
  await sweep({
    from: "publish",
    prepare: () => void (before = sentToClay.length),
    step: (f) => advance(f, ref, { runner, maxSteps: 1 }),
    done: past("document"),
    after: (f) => {
      expect(sentToClay.slice(before).filter((c) => c.startsWith("workflows publish "))).toHaveLength(1);
      expect(existsSync(join(playDir(f, ref), "published.json"))).toBe(true);
    },
  });
}, 120_000);

/** The play as a gw killed between recording an approval and moving the play leaves it. */
async function recorded(gate: "A" | "B"): Promise<Factory> {
  const f = copy((await points)[gate === "A" ? "gateA" : "gateB"]);
  const before = loadPlay(f, ref);
  decideGate(f, ref, gate === "A" ? A : B);
  savePlay(f, before);
  return f;
}

test("an approval on record is never applied to files that changed since", async () => {
  for (const [gate, file] of [["A", "spec.md"], ["A", "plan.md"], ["B", "verification.md"]] as const) {
    const f = await recorded(gate);
    const path = join(playDir(f, ref), file);
    writeFileSync(path, `${readFileSync(path, "utf8")}\nOne more thing nobody approved.\n`);
    const play = await advance(f, ref, { runner });
    expect([play.stage, play.status]).toEqual([gate === "A" ? "gate_a" : "gate_b", "gate"]);
    expect(play.statusMessage).toStartWith(`Greenware was stopped before it applied your approval, and it no longer applies: Gate ${gate} changed since you reviewed it`);
    // It is spent: putting the file back doesn't bring it back, and the person decides again.
    writeFileSync(path, readFileSync(path, "utf8").replace("\nOne more thing nobody approved.\n", ""));
    expect((await advance(f, ref, { runner })).status).toBe("gate");
    expect(nextStep(f, loadPlay(f, ref)).command).toStartWith(`gw approve acme/p-01 --gate ${gate}`);
  }
}, 60_000);

test("an approval from an earlier visit to the gate is not taken for this one", async () => {
  const f = await recorded("A");
  const play = loadPlay(f, ref);
  const later = new Date(Date.now() + 1000).toISOString();
  savePlay(f, { ...play, attempts: [...play.attempts, { ...play.attempts.at(-1)!, endedAt: later }] });
  expect(goesOn(f, loadPlay(f, ref))).toBe(false);
  expect((await advance(f, ref, { runner })).stage).toBe("gate_a");
}, 60_000);

test("a play v0.20.1 left between its two writes goes on", async () => {
  const at = await points;
  // It saved the next stage first, and the status after.
  const half = (from: Point, decide: (f: Factory) => unknown) => {
    const f = copy(at[from]);
    const status = loadPlay(f, ref).status;
    decide(f);
    savePlay(f, { ...loadPlay(f, ref), status });
    return f;
  };
  const cases: [Factory, PlayState["stage"]][] = [
    [half("gateA", (f) => decideGate(f, ref, A)), "build"],
    [half("gateA", (f) => decideGate(f, ref, { gate: "A", decision: "rejected", comment: "use the last 30 days instead" })), "plan"],
    [half("gateB", (f) => decideGate(f, ref, B)), "publish"],
  ];
  for (const [f, stage] of cases) {
    expect(loadPlay(f, ref).status).toBe("gate");
    expect(nextStep(f, loadPlay(f, ref)).command).toBe("gw run acme/p-01 --detach");
    const play = await advance(f, ref, { runner, maxSteps: 0 });
    expect([play.stage, play.status]).toEqual([stage, "ready"]);
  }
  // And one it left on its way to a gate.
  const f = copy(at.gateA);
  const summary = loadPlay(f, ref).statusMessage;
  savePlay(f, { ...loadPlay(f, ref), status: "running", statusMessage: "Plan (attempt 1)" });
  expect(await take(f)).toBe("retry");
  expect((await advance(f, ref, { runner })).statusMessage).toContain(summary!.split(" · ").at(-1)!);
}, 60_000);

test("gw run goes on from an answer and from an approval that were only recorded", async () => {
  const io = { json: true, print() {}, emit() {} };
  const run = (f: Factory) => carryOn(f, io, { command: "run", ref, t0: new Date().toISOString() }, {});
  const answered = copy((await points).answers);
  const waiting = loadPlay(answered, ref);
  for (const q of openQuestions(loadQuestions(answered, ref))) answerQuestion(answered, ref, q.id, null);
  savePlay(answered, waiting);
  await run(answered);
  expect(loadPlay(answered, ref).stage).toBe("gate_a");
  const approved = await recorded("A");
  await run(approved);
  expect(loadPlay(approved, ref).stage).toBe("gate_b");
}, 60_000);
