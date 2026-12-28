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
import { ClayTwin } from "../src/clay/twin.ts";
import { loadTwinConfig } from "../src/clay/twin-faults.ts";
import { carryOn } from "../src/cli/drive.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { decide } from "../src/core/decisions.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { approvalPath, gateReview, isGateApproved, loadApproval, NEEDS_RULING, reopenGate, reviewGate } from "../src/core/gates.ts";
import { draftSteps } from "../src/core/gate-steps.ts";
import { inspectRun } from "../src/core/lease.ts";
import { resolveInterruptedCall } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { goesOn } from "../src/core/pick-up.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, openQuestions } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, tempFactory } from "./helpers.ts";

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
  reviewGate(t.f, ref, "B"); // the person reads it before anything is approved
  keep("gateB");
  decideShown(t.f, ref, B);
  keep("publish");
  return at;
})();

/** What the person or their agent types for the suggested command, done through the function the command calls. Returns its verb. */
async function take(f: Factory): Promise<string> {
  const play = loadPlay(f, ref);
  const next = nextStep(f, play);
  const verb = /^gw (\w+)/.exec(next.command ?? "")?.[1] ?? "nothing";
  const words = /--comment ("|')([\s\S]+?)\1/.exec(next.command ?? "")?.[2];
  expect(next.reason).not.toContain("An earlier gw kept only the comment");
  const to = /--to (\w+)/.exec(next.command ?? "")?.[1];
  const gate = /--gate ([AB])/.exec(next.command ?? "")?.[1] as "A" | "B";
  if (verb === "run") {
    // The rule `gw run` goes by (carryOn): anything else only prints where the play is.
    expect(goesOn(f, play) || inspectRun(f, play).state === "stale").toBe(true);
    // One stage at a time, so a sweep sees where the play lands: finishing what a kill cut short is a step of its own.
    await advance(f, ref, { runner, maxSteps: goesOn(f, play) && play.status !== "ready" ? 0 : 1 });
  } else if (verb === "retry") {
    resetForRetry(f, ref);
    // The command runs the play too, and a play that was ready before it only needs that.
    if (play.status === "ready") await advance(f, ref, { runner, maxSteps: 1 });
  }
  else if (verb === "questions") acceptAllDefaults(f, ref);
  else if (verb === "show") gateReview(f, ref, play.stage === "gate_a" ? "A" : "B");
  else if (verb === "approve") decideShown(f, ref, gate === "A" ? A : B);
  else if (verb === "reject") decideGate(f, ref, { gate, decision: "rejected", comment: words, to });
  else if (verb === "reopen") reopenGate(f, ref, { gate, comment: words! });
  else if (verb === "client") {
    // gw was killed between putting the publish on record and sending it, so a look in Clay shows nothing live and nothing held.
    const callId = /^gw client resolve-call acme (\S+) /.exec(next.command!)![1]!;
    const published = (JSON.parse(new ClayTwin(f.root).exec(["workflows", "get", snapshotOf(f, play)!.workflowId], f.root, undefined as never)!.stdout) as { publishedSnapshotId: string | null }).publishedSnapshotId;
    expect([published, loadTwinConfig(f.root).requests ?? {}]).toEqual([null, {}]);
    resolveInterruptedCall(f, "acme", callId, "did-not-happen", { by: "pat" });
  }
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
        took.push(await take(f));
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
    step: (f) => decideShown(f, ref, B),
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

test("Publish going back to Gate B for a step the person didn't see: the old approval never goes on", async () => {
  let before = 0;
  let moved = false;
  await sweep({
    from: "publish",
    prepare: (f) => {
      moved = false;
      const { mac: _, ...a } = loadApproval(f, ref, "B")! as unknown as Record<string, unknown>;
      const step = draftSteps(f, loadPlay(f, ref)).steps.find((s) => s.name.startsWith("Write to Audiences"))!;
      writeSignedRecord(f, approvalPath(f, ref, "B"), "approval", { ...a, staysOff: [{ id: step.id, name: step.name, why: "x" }] });
      decide(f, "acme", { key: "contacts.do_not_contact", value: "northwind.example", by: "sam" });
      before = sentToClay.length;
    },
    step: (f) => advance(f, ref, { runner, maxSteps: 1 }),
    killed: (f) => void (moved = loadPlay(f, ref).stage === "gate_b"),
    done: (p, f) => p.stage === "gate_b" && p.status === "gate" && !isGateApproved(f, ref, "B"),
    after: (f, took) => {
      expect(took).not.toContain("approve");
      expect(sentToClay.slice(before).filter((c) => c.startsWith("workflows publish "))).toEqual([]);
      // Whichever write it was, the first run after it says why, and what the client decided since the approval.
      if (moved) expect(took.filter((x) => x === "run").length).toBeLessThan(2);
      const { statusMessage, askAgain } = loadPlay(f, ref);
      expect(statusMessage).toMatch(/^Publish came back and published nothing, because your approval doesn't cover this: .* was to stay off when you approved, and would now run after publishing\. · what you said with it: "Twin demo has no holdouts" · Changed since you approved: the client decision contacts\.do_not_contact · It waits at the gate again · Gate B: /);
      expect(askAgain).toBeUndefined();
      expect(loadApproval(f, ref, "B")?.voided?.why).toContain("was to stay off when you approved");
    },
  });
}, 120_000);

test("an approval a kill cut short, and Clay can't be read at some point while it is finished: nothing the person wasn't shown is written into it", async () => {
  const base = copy((await points).gateB);
  await killedAt(base, ref, "approvals/B.json", () => decideGate(base, ref, B));
  const real = ClayTwin.prototype.exec;
  /** Finishes it with every read of the draft from the `n`th on refused. */
  const finish = async (n: number, staysOff?: object[]) => {
    const f = copy(base.root);
    if (staysOff) {
      const { mac: _, ...a } = loadApproval(f, ref, "B")! as unknown as Record<string, unknown>;
      writeSignedRecord(f, approvalPath(f, ref, "B"), "approval", { ...a, staysOff });
    }
    let reads = 0;
    ClayTwin.prototype.exec = function (...args) {
      return args[0].slice(0, 3).join(" ") === "workflows graph get" && ++reads >= n ? { exitCode: 6, stdout: "", stderr: '{"error":{"code":"not_found","message":"No workflow"}}' } : real.apply(this, args);
    };
    try {
      return { play: await advance(f, ref, { runner, maxSteps: 0 }), approval: loadApproval(f, ref, "B")!, failed: reads >= n };
    } finally {
      ClayTwin.prototype.exec = real;
    }
  };
  const step = draftSteps(base, loadPlay(base, ref)).steps.find((s) => s.name.startsWith("Write to Audiences"))!;
  const shown = [{ id: step.id, name: step.name, why: "x" }];
  let failures = 0;
  for (let n = 1; ; n++) {
    const wrong = await finish(n, shown);
    expect([n, wrong.play.stage, wrong.play.status, wrong.approval.decision, wrong.approval.staysOff]).toEqual([n, "gate_b", "gate", "rejected", shown]);
    const right = await finish(n);
    expect([n, right.approval.staysOff]).toEqual([n, []]);
    if (!right.failed) {
      expect(right.play.stage).toBe("publish");
      break;
    }
    failures++;
    expect([n, right.play.stage, right.approval.decision]).toEqual([n, "gate_b", "rejected"]);
  }
  expect(failures).toBeGreaterThan(1);
}, 120_000);

const LIMIT = "Plan limit: cap 25 -> 10";
const NO = "Changed my mind, do not send this to anyone";
const append = (f: Factory, file: string) => writeFileSync(join(playDir(f, ref), file), `${readFileSync(join(playDir(f, ref), file), "utf8")}\nOne more thing nobody approved.\n`);

/** What a person may do between a kill and the next run. None of it leaves the old yes to go on with. */
const SINCE: Record<string, (f: Factory, gate: "A" | "B") => unknown> = {
  "stopped and retried": async (f) => (await stopPlay(f, ref, { comment: NO }), resetForRetry(f, ref)),
  rejected: (f, gate) => decideGate(f, ref, { gate, decision: "rejected", comment: NO }),
  "a file edited": (f, gate) => append(f, gate === "A" ? "spec.md" : "verification.md"),
  "a question edited": (f) => writeFileSync(join(playDir(f, ref), NEEDS_RULING), "# Needs ruling\n\n1. Send to every contact at once? Recommended: keep them.\n"),
};
for (const [gate, from, decision] of [["A", "gateA", A], ["B", "gateB", B]] as const) {
  test(`after a kill while Gate ${gate} is approved, a stop, a rejection or an edit ends the approval`, async () => {
    let unapplied = 0;
    for (let n = 1; ; n++) {
      const dead = copy((await points)[from]);
      const { killed } = await killedAt(dead, ref, n, () => decideGate(dead, ref, decision));
      // Moved on: the approval was applied, and there is nothing to finish.
      if (!killed || loadPlay(dead, ref).status !== "gate") break;
      const given = loadApproval(dead, ref, gate)?.decision === "approved";
      if (given) unapplied++;
      for (const [what, act] of Object.entries(SINCE)) {
        // Gate B asks no planner's question, and a gate with nothing on record is only a gate.
        if ((gate === "B" && what === "a question edited") || (!given && n > 1)) continue;
        const f = copy(dead.root);
        await act(f, gate);
        const play = await advance(f, ref, { runner, maxSteps: 0 });
        const where = `${what}, killed at write ${n}: ${play.stage} ${play.status}`;
        expect(where).toBe(`${what}, killed at write ${n}: ${what === "rejected" ? (gate === "A" ? "plan ready" : "build ready") : `gate_${gate.toLowerCase()} gate`}`);
        expect(isGateApproved(f, ref, gate)).toBe(false);
        // What they had said with the yes is still there.
        if (given && what !== "rejected") expect(readFileSync(join(playDir(f, ref), "approvals", `${gate}.json`), "utf8")).toContain(gate === "A" ? "1: keep them" : "Twin demo has no holdouts");
      }
      rmSync(dead.root, { recursive: true, force: true });
    }
    expect(unapplied).toBeGreaterThan(1);
  }, 120_000);
}

test("a stop cut short at any of its writes leaves no approval to go on with, and the history is finished later", async () => {
  for (const gate of ["A", "B"] as const) {
    const base = await recorded(gate);
    let cut = 0;
    for (let n = 1; ; n++) {
      const f = copy(base.root);
      const { killed, wrote } = await killedAt(f, ref, n, () => stopPlay(f, ref, { comment: NO }));
      if (!killed) break;
      if (!wrote.length) continue; // nothing of the stop was said yet
      cut++;
      expect([n, wrote[0], isGateApproved(f, ref, gate)]).toEqual([n, `approvals/${gate}.json`, false]);
      if (loadPlay(f, ref).status === "stopped") resetForRetry(f, ref);
      const play = await advance(f, ref, { runner, maxSteps: 0 });
      expect([play.stage, play.status]).toEqual([gate === "A" ? "gate_a" : "gate_b", "gate"]);
      expect(events(f, "gate.decided").filter((e) => e.data.gate === gate && e.data.decision === "approved")).toHaveLength(1);
      expect(events(f, "note").filter((e) => e.data.approvalVoided)).toHaveLength(1);
      rmSync(f.root, { recursive: true, force: true });
    }
    expect(cut).toBeGreaterThan(2);
  }
}, 60_000);

test("a client decision added, changed or gone since an approval sends an interrupted one back to its gate, with the keys", async () => {
  const at = await points;
  const log = (f: Factory) => join(f.root, "clients", "acme", "decisions.jsonl");
  const cases: [string, (f: Factory) => unknown, string][] = [
    ["a new exclusion", (f) => decide(f, "acme", { key: "contacts.do_not_contact", value: "northwind.example, globex.example: legal says never contact", by: "sam" }), "the client decision contacts.do_not_contact"],
    ["a name added to one", (f) => decide(f, "acme", { key: "accounts.never_contact", value: "initech.example, globex.example", by: "sam" }), "the client decision accounts.never_contact"],
    ["other reps", (f) => decide(f, "acme", { key: "routing.reps", value: "Kim Osei, Ana Ruiz", by: "sam" }), "the client decision routing.reps"],
    ["another size", (f) => decide(f, "acme", { key: "icp.employees", value: "50-500", by: "sam" }), "the client decision icp.employees"],
    ["one gone, one new", (f) => (writeFileSync(log(f), readFileSync(log(f), "utf8").split("\n").filter((l) => !l.includes("icp.employees")).join("\n")), decide(f, "acme", { key: "zz.unrelated", value: "x1", by: "sam" })), "the client decision icp.employees; the client decision zz.unrelated"],
  ];
  for (const gate of ["A", "B"] as const) {
    const base = copy(at[gate === "A" ? "gateA" : "gateB"]);
    for (const [key, value] of [["accounts.never_contact", "initech.example"], ["routing.reps", "Dana Whitfield, Lee Moreno"], ["icp.employees", "200-2000"]] as const) decide(base, "acme", { key, value, by: "sam" });
    gateReview(base, ref, gate);
    await killedAt(base, ref, `approvals/${gate}.json`, () => decideShown(base, ref, gate === "A" ? A : B));
    for (const [what, change, names] of cases) {
      const f = copy(base.root);
      change(f);
      const back = await advance(f, ref, { runner, maxSteps: 0 });
      expect([what, back.stage, back.status]).toEqual([what, gate === "A" ? "gate_a" : "gate_b", "gate"]);
      expect(back.statusMessage).toContain(`Changed: ${names}.`);
    }
    // Nothing decided since: the same approval goes on.
    expect((await advance(base, ref, { runner, maxSteps: 0 })).stage).toBe(gate === "A" ? "build" : "publish");
  }
}, 60_000);

test("a play v0.20.1 left at Publish whose stop was cut short is reopened, never retried for good", async () => {
  const f = copy((await points).publish);
  savePlay(f, { ...loadPlay(f, ref), status: "gate" });
  await killedAt(f, ref, "approvals/B.json", () => stopPlay(f, ref, { comment: NO }));
  const stuck = await advance(f, ref, { runner });
  expect([stuck.stage, stuck.status, existsSync(join(playDir(f, ref), "published.json"))]).toEqual(["publish", "blocked", false]);
  expect(nextStep(f, stuck).command).toStartWith("gw reopen acme/p-01 --gate B --comment ");
  reopenGate(f, ref, { gate: "B", comment: "check it again before anything is sent" });
  expect([loadPlay(f, ref).stage, loadPlay(f, ref).status]).toEqual(["build", "ready"]);
}, 60_000);

test("an approval that no longer applies keeps the person's words and enters the history", async () => {
  const f = copy((await points).gateA);
  await killedAt(f, ref, "approvals/A.json", () => decideGate(f, ref, A));
  expect(events(f, "gate.decided")).toHaveLength(0);
  append(f, "plan.md");
  const play = await advance(f, ref, { runner, maxSteps: 0 });
  expect(play.statusMessage).toContain('what you said with it: "1: keep them"');
  expect(loadApproval(f, ref, "A")).toMatchObject({ decision: "rejected", comment: "1: keep them", voided: { why: expect.stringContaining("Changed: plan.md") } });
  expect(events(f, "gate.decided").map((e) => e.data.comment)).toEqual(["1: keep them"]);
  // It is their yes that ended, not a no of theirs: nothing suggests a rejection.
  expect(nextStep(f, play).command).toStartWith("gw approve acme/p-01 --gate A");
});

test("an approval is finished only while the gate shows what it showed: limits, the client's other plays, counts", async () => {
  const cases: ["A" | "B", (f: Factory) => unknown, string][] = [
    ["A", (f) => (f.config.maxCreditsPerPlay = 100), "the limits in factory.yaml"],
    ["B", (f) => (f.config.maxUnverifiedShare = 0.01), "the limits in factory.yaml"],
    ["B", (f) => createPlay(f, "acme", "win back churned accounts", { id: "p-02" }), "the client's other plays"],
    ["A", (f) => writeFileSync(join(playDir(f, ref), "requirements.json"), readFileSync(join(playDir(f, ref), "requirements.json"), "utf8").replace(/"need": "/, '"need": "really, ')), "Changed: requirements.json"],
  ];
  for (const [gate, change, names] of cases) {
    const f = await recorded(gate);
    change(f);
    const play = await advance(f, ref, { runner, maxSteps: 0 });
    expect([play.stage, play.status]).toEqual([gate === "A" ? "gate_a" : "gate_b", "gate"]);
    expect(play.statusMessage).toContain(names);
  }
  // One an older gw recorded doesn't say what was shown, so it is asked again.
  const f = await recorded("A");
  const { shown: _, mac: __, ...old } = loadApproval(f, ref, "A")!;
  writeSignedRecord(f, approvalPath(f, ref, "A"), "approval", old);
  expect((await advance(f, ref, { runner, maxSteps: 0 })).statusMessage).toContain("an earlier gw recorded it");
}, 60_000);

test("the command suggested for an interrupted rejection has everything it was given with", async () => {
  const f = copy((await points).gateB);
  const row = [...new Set((JSON.parse(readFileSync(join(playDir(f, ref), "verification.json"), "utf8")).verdicts as { rows?: string[]; rowIds?: string[] }[]).flatMap((v) => v.rowIds ?? v.rows ?? []))][0]!;
  await killedAt(f, ref, "approvals/B.json", () => decideGate(f, ref, { gate: "B", decision: "rejected", comment: "run this row again", to: "verify", rows: [row] }));
  expect(nextStep(f, loadPlay(f, ref)).command).toBe(`gw reject acme/p-01 --gate B --to verify --rows ${row} --comment "run this row again"`);
  const g = copy((await points).gateA);
  rmSync(join(playDir(g, ref), NEEDS_RULING));
  await killedAt(g, ref, "approvals/A.json", () => decideGate(g, ref, { gate: "A", decision: "rejected", comment: LIMIT, approveReplan: true }));
  expect(nextStep(g, loadPlay(g, ref)).command).toBe(`gw reject acme/p-01 --gate A --comment "${LIMIT}" --approve`);
});

test("stopping a play v0.20.1 left half approved puts it back at the gate, and its rejection with no loop left waits for a person", async () => {
  const f = copy((await points).gateA);
  decideGate(f, ref, A);
  savePlay(f, { ...loadPlay(f, ref), status: "gate" });
  await stopPlay(f, ref, { comment: NO });
  resetForRetry(f, ref);
  expect(loadPlay(f, ref).statusMessage).toStartWith("Gate A: the approval on record ended when the play was stopped");
  const back = await advance(f, ref, { runner, maxSteps: 0 });
  expect(back.statusMessage).not.toContain("approved");
  expect([back.stage, back.status, isGateApproved(f, ref, "A")]).toEqual(["gate_a", "gate", false]);

  const g = copy((await points).gateB);
  savePlay(g, { ...loadPlay(g, ref), buildLoops: g.config.maxBuildLoops });
  decideGate(g, ref, { gate: "B", decision: "rejected", comment: "cap the seeds at 10" });
  savePlay(g, { ...loadPlay(g, ref), status: "gate" });
  const held = await advance(g, ref, { runner });
  expect([held.stage, held.status]).toEqual(["build", "manual"]);
  expect(held.statusMessage).toContain("no build loop left");
}, 60_000);

/** The play as a gw killed between recording an approval and moving the play leaves it. */
async function recorded(gate: "A" | "B"): Promise<Factory> {
  const f = copy((await points)[gate === "A" ? "gateA" : "gateB"]);
  const before = loadPlay(f, ref);
  decideShown(f, ref, gate === "A" ? A : B);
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
    [half("gateB", (f) => decideShown(f, ref, B)), "publish"],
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
