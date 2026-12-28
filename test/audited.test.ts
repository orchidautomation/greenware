import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { killedAt } from "./kill.ts";
import { auditedHashes, auditProblem } from "../src/core/audited.ts";
import { acceptFindings, advance, resetForRetry } from "../src/core/engine.ts";
import { approvalPath, gateReview, loadApproval, reopenGate } from "../src/core/gates.ts";
import { gateBlock, inShort } from "../src/core/gate-block.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { nextStep } from "../src/core/next.ts";
import { loadPlay, playDir, savePlay } from "../src/core/play.ts";
import type { AuditRecord, PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed, factoryAt, readBy, type TempFactory, withA3Failed } from "./helpers.ts";

// ORCHID-802: Gate B is approved only on what Audit passed (audit.json, audit.md, build.json) and on the review last shown.

setDefaultTimeout(110_000);

const REF = { client: "acme", id: "p-01" };
const NAME = "acme/p-01";
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const scripted = new ScriptedRunner("lookalikes");
const YES = { gate: "B", decision: "approved", acceptUnverified: "The sample client has no holdout data", ackNoStandards: true } as const;
const BLOCKER = { area: "safety", severity: "blocker", finding: "It messages people who opted out" } as const;
const ASKS: AuditRecord = { verdict: "changes_requested", findings: [BLOCKER] };
const HUMAN: AuditRecord = { verdict: "changes_requested", findings: [{ area: "style", severity: "needs_human", finding: "pick the sender name" }] };
const COMMAND = `gw reject ${NAME} --gate B --to verify --comment "verify and audit this draft again: the audit on file no longer counts"`;

let t: TempFactory;
afterEach(() => t?.cleanup());
beforeAll(async () => (await factoryAt("gate_b")).cleanup());

const now = () => loadPlay(t.f, REF);
const file = (name: string) => join(playDir(t.f, REF), name);
const put = (name: string, value: unknown) => writeFileSync(file(name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
const change = (name: string, by: Record<string, unknown>) => put(name, { ...JSON.parse(readFileSync(file(name), "utf8")), ...by });
const show = () => gateReview(t.f, REF, "B")!.hash;
const approve = (expectedArtifactHash?: string) => readBy(() => decideConfirmed(t.f, REF, { ...YES, expectedArtifactHash }));
/** Why the approval was refused, with nothing approved and the play still at its gate. */
function refused(expected?: string): string {
  let said = "";
  try {
    approve(expected);
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).not.toBe("");
  expect(existsSync(approvalPath(t.f, REF, "B"))).toBe(false);
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
  return said;
}
const published = () => existsSync(file("published.json"));
/** An Audit that writes this. */
const auditing = (audit: AuditRecord): Runner => ({
  name: "scripted+",
  runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "audit") writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify(audit));
    return r;
  },
});
/** The play as a gw that kept no record of the audit leaves it. */
const fromOlder = (play: PlayState = now()) => savePlay(t.f, { ...play, auditedHashes: undefined });
/** Types a printed line into a shell, as a person pastes it. */
function paste(line: string) {
  const r = Bun.spawnSync(["sh", "-c", `gw() { bun "${MAIN}" "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

describe("a file Gate B rests on changes", () => {
  test("nothing changed: approved, and published", async () => {
    t = await factoryAt("gate_b");
    expect(Object.keys(now().auditedHashes!).sort()).toEqual(["audit.json", "audit.md", "build.json"]);
    show();
    approve();
    expect(await advance(t.f, REF, { runner: scripted })).toMatchObject({ status: "done" });
    expect(published()).toBe(true);
  });

  test("audit.json before the review is shown", async () => {
    t = await factoryAt("gate_b");
    change("audit.json", { findings: [] });
    show();
    expect(refused()).toBe(`Gate B: nothing was approved, because audit.json changed after Audit passed, so nobody checked what it says now. To have the draft verified and audited again: ${COMMAND}`);
  });

  test("audit.json becomes a blocker before the review is shown: both reasons are given", async () => {
    t = await factoryAt("gate_b");
    put("audit.json", { ...ASKS, findings: [{ ...BLOCKER, finding: `It messages people\n\u001b[2Jwho opted out` }] });
    show();
    const said = refused();
    expect(said).toContain("audit.json changed after Audit passed");
    expect(said).toContain("audit.json asks for changes that nobody has ruled on (F1: [safety] It messages people who opted out)");
  });

  test("the same blocker after the review was shown, approved without --expect", async () => {
    t = await factoryAt("gate_b");
    show();
    put("audit.json", ASKS);
    expect(refused()).toContain("audit.json changed after Audit passed");
  });

  test("audit.json after the review was shown, approved with the hash it printed", async () => {
    t = await factoryAt("gate_b");
    const hash = show();
    change("audit.json", { findings: [] });
    expect(refused(hash)).toContain("audit.json changed after Audit passed");
  });

  test("audit.json after the approval: nothing is published", async () => {
    t = await factoryAt("gate_b");
    approve(show());
    change("audit.json", { findings: [] });
    const play = await advance(t.f, REF, { runner: scripted });
    expect(play.status).not.toBe("done");
    expect(play.statusMessage).toStartWith("Publish: Gate B's approval no longer counts: audit.json changed after Audit passed");
    expect(published()).toBe(false);
  });

  test("build.json, which Gate B's hash doesn't hold, and audit.md: each is named", async () => {
    t = await factoryAt("gate_b");
    const hash = show();
    change("build.json", { workflowId: "wf_other" });
    expect(show()).toBe(hash);
    expect(refused(hash)).toContain("because build.json changed after Audit passed, so nobody checked what it says now.");
    put("audit.md", `${readFileSync(file("audit.md"), "utf8")}\nLooks fine.\n`);
    show();
    expect(refused()).toContain("because audit.md and build.json changed after Audit passed, so nobody checked what they say now.");
  });

  test("verification.json after the review was shown", async () => {
    t = await factoryAt("gate_b");
    show();
    const { verdicts } = JSON.parse(readFileSync(file("verification.json"), "utf8"));
    change("verification.json", { verdicts: verdicts.map((v: object) => ({ ...v, evidence: "other words" })) });
    expect(refused()).toContain("The verified report is missing, changed or predates evidence checks");
  });

  test("a file put back as it was can be approved again", async () => {
    t = await factoryAt("gate_b");
    const was = readFileSync(file("audit.json"), "utf8");
    show();
    put("audit.json", ASKS);
    refused();
    put("audit.json", was);
    expect(approve().decision).toBe("approved");
  });
});

test("an approval without --expect covers the whole review last shown: a changed file refuses it, is named, and the new review can be approved", async () => {
  t = await factoryAt("gate_b");
  show();
  // Not one Audit wrote, so only the review's own hash can tell.
  put("verification.md", `${readFileSync(file("verification.md"), "utf8")}\nEvery row passed.\n`);
  const said = refused();
  expect(said).toStartWith("Gate B: nothing was approved, because it changed since the review last shown:\n- verification.md changed\n");
  expect(said).toContain("The review now:");
  const hash = /--expect ([0-9a-f]{64})/.exec(said)![1]!;
  expect(approve(hash).review?.hash).toBe(hash);
});

describe("what an audit asks for is never approved unruled, whoever wrote it", () => {
  /** The signed record says these are the files Audit passed. */
  const onRecord = async (audit: AuditRecord) => {
    t = await factoryAt("audit");
    const play = await advance(t.f, REF, { runner: auditing(audit) });
    // Held at Audit as it should be; put at the gate by hand, with the record matching.
    return savePlay(t.f, { ...play, stage: "gate_b", status: "gate", buildLoops: 0 });
  };

  test("a needs-a-human finding with no ruling, and with one", async () => {
    const play = await onRecord(HUMAN);
    show();
    expect(refused()).toContain("because audit.json asks for changes that nobody has ruled on (F1: [style] pick the sender name). To have");
    savePlay(t.f, { ...play, stage: "audit", status: "manual" });
    expect(acceptFindings(t.f, REF, { comment: "Send it as Sam", by: "sam" })).toMatchObject({ stage: "gate_b", status: "gate" });
    show();
    expect(approve().decision).toBe("approved");
  });

  test("with a snapshot of another draft, that is the one reason given: the rulings are on a draft too", async () => {
    t = await factoryAt("audit");
    expect(await advance(t.f, REF, { runner: auditing(HUMAN) })).toMatchObject({ stage: "audit", status: "manual" });
    acceptFindings(t.f, REF, { comment: "Send it as Sam", by: "sam" });
    expect(auditProblem(t.f, now())).toBeNull();
    savePlay(t.f, { ...now(), builtDraft: { ...now().builtDraft!, snapshotId: "wfs_other" } });
    const said = refused();
    expect(auditProblem(t.f, now())).toBeNull(); // so no review names two ways back
    expect(said).toContain("its last Build recorded wfs_other");
    expect(said).not.toContain("nobody has ruled on");
    expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: expect.stringContaining("build it again and record the draft") });
    put("audit.md", "# Another");
    expect(refused()).toContain("its last Build recorded wfs_other");
  });

  test("a blocker, and one written as a pass", async () => {
    t = await factoryAt("gate_b");
    for (const audit of [ASKS, { ...ASKS, verdict: "pass" } as AuditRecord]) {
      put("audit.json", audit);
      savePlay(t.f, { ...now(), auditedHashes: auditedHashes(t.f, REF) });
      show();
      expect(refused()).toContain("because audit.json asks for changes that nobody has ruled on (F1: [safety] It messages people who opted out). To have");
    }
  });

  test("a finding about credits is advice, and stops nothing", async () => {
    t = await factoryAt("audit");
    const play = await advance(t.f, REF, { runner: auditing({ verdict: "changes_requested", findings: [{ ...BLOCKER, area: "credits" }] }) });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    show();
    expect(approve().decision).toBe("approved");
  });

  test("audit.json that can't be read, or is gone", async () => {
    t = await factoryAt("gate_b");
    show();
    put("audit.json", "{");
    expect(refused()).toContain("because audit.json can't be read. To have");
    rmSync(file("audit.json"));
    expect(refused()).toContain(COMMAND);
    expect(paste(`${COMMAND} --no-run`).code).toBe(0);
    expect(now()).toMatchObject({ stage: "verify", status: "ready" });
  });
});

describe("between Audit passing and Gate B opening", () => {
  test("a late write is seen: the gate says so, and gw names the way on", async () => {
    t = await factoryAt("audit");
    // Audit's result is on record, and gw is stopped before the gate opens.
    await killedAt(t.f, REF, "p-01/state.json audit·running success", () => advance(t.f, REF, { runner: scripted, maxSteps: 1 }));
    expect(now()).toMatchObject({ stage: "audit", attempts: expect.arrayContaining([expect.objectContaining({ stage: "audit", outcome: "success" })]) });
    expect(now().auditedHashes).toBeDefined();
    const kept = now().auditedHashes;
    change("audit.json", { findings: [] });
    savePlay(t.f, { ...now(), stage: "gate_b", status: "ready" });
    const play = await advance(t.f, REF, { runner: scripted });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate", auditedHashes: kept });
    expect(play.statusMessage).toContain("the audit on file can't be approved (gw show says why, with the command)");
    expect(nextStep(t.f, play)).toMatchObject({ action: "reject_gate", needsHuman: true, command: COMMAND });
    show();
    expect(refused()).toContain("audit.json changed after Audit passed");
  });

  test("gw killed at any write there: the play still reaches a gate that can be approved", async () => {
    for (const at of ["p-01/state.json audit·running success", "p-01/state.json gate_b·ready"]) {
      t = await factoryAt("audit");
      expect((await killedAt(t.f, REF, at, () => advance(t.f, REF, { runner: scripted, maxSteps: 1 }))).killed).toBe(true);
      expect(await advance(t.f, REF, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(auditProblem(t.f, now())).toBeNull();
      show();
      expect(approve().decision).toBe("approved");
      t.cleanup();
    }
  });

  test("a file that changes while a person rules on Audit's findings: no ruling is recorded, and Audit can run again", async () => {
    t = await factoryAt("audit");
    expect(await advance(t.f, REF, { runner: auditing(HUMAN) })).toMatchObject({ stage: "audit", status: "manual" });
    change("audit.json", { findings: [...HUMAN.findings, { area: "safety", severity: "needs_human", finding: "It has no send limit" }] });
    expect(() => acceptFindings(t.f, REF, { comment: "Send it as Sam", by: "sam" })).toThrow(`audit.json changed after Audit ran, so a ruling now could be on something Audit never said. Run Audit again: gw retry ${NAME}`);
    expect(now().accepted).toBeUndefined();
    expect(resetForRetry(t.f, REF)).toMatchObject({ stage: "audit", status: "ready" });
  });
});

describe("Audit stands on the files it was given", () => {
  const RETRY = `gw retry ${NAME} --from build`;
  /** Runs `also` while the stage's agent works, and counts how often each stage's agent ran. */
  const during = (stage: string, also: () => void) => {
    const ran: string[] = [];
    const runner: Runner = { name: "scripted+", runStage: async (ctx) => {
      ran.push(ctx.stage);
      const r = await scripted.runStage(ctx);
      if (ctx.stage === stage && ran.filter((x) => x === stage).length === 1) also();
      return r;
    } };
    return { ran, runner };
  };

  test("build.json, or Verify's report, written to while Audit runs: that audit doesn't count, and Audit runs again on what is there", async () => {
    for (const [name, write] of [["build.json", () => change("build.json", { notes: "written by a Claude left open from Build" })], ["verification.md", () => put("verification.md", `${readFileSync(file("verification.md"), "utf8")}\nCheap.\n`)]] as const) {
      t = await factoryAt("audit");
      const { ran, runner } = during("audit", write);
      const play = await advance(t.f, REF, { runner });
      expect(ran).toEqual(["audit", "audit"]);
      const audits = play.attempts.filter((a) => a.stage === "audit");
      expect(audits.map((a) => a.outcome)).toEqual(["flawed", "success"]);
      expect(audits[0]!.errors[0]).toStartWith(`${name} changed while Audit ran, so this audit may not be about what it says now`);
      expect(play).toMatchObject({ stage: "gate_b", status: "gate", auditedHashes: auditedHashes(t.f, REF) });
      show();
      expect(approve().decision).toBe("approved");
      t.cleanup();
    }
  });

  test("verification.json written to while Audit runs: Verify runs again before another Audit is paid for, and Gate B can be approved", async () => {
    t = await factoryAt("audit");
    const { ran, runner } = during("audit", () => change("verification.json", { note: "written by somebody else" }));
    const play = await advance(t.f, REF, { runner });
    expect(ran).toEqual(["audit", "verify", "audit"]);
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    show();
    expect(approve().decision).toBe("approved");
  });

  test("verification.json changed after Verify in a play from an older gw: Verify runs again, and Gate B says what the first tests found, or that it can't be read", async () => {
    // A3 failed in the report gw accepted. Changed elsewhere, it still says so; changed to a pass, nobody can tell what it said.
    for (const [passes, said] of [[false, "A3 failed in an earlier test"], [true, "Greenware can't read what an earlier test found of A1, A2, A3, A4"]] as const) {
      t = await factoryAt("gate_b");
      savePlay(t.f, { ...await withA3Failed(t.f), failedChecks: undefined });
      const { verdicts } = JSON.parse(readFileSync(file("verification.json"), "utf8"));
      change("verification.json", { note: "written by somebody else", verdicts: verdicts.map((v: { id: string }) => (passes && v.id === "A3" ? { ...v, status: "passed" } : v)) });
      const play = await advance(t.f, REF, { runner: scripted, maxSteps: 1 });
      expect(play).toMatchObject({ stage: "verify", status: "ready" });
      expect(play.failedChecks!.find((x) => x.id === "A3")!.unread).toBe(passes ? true : undefined);
      expect(play.failedChecks!.filter((x) => x.id !== "A3").every((x) => x.unread)).toBe(true);
      const atGate = await advance(t.f, REF, { runner: scripted });
      expect(atGate).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(paste(`gw show ${NAME}`).out.replace(/\s+/g, " ")).toContain(said);
      t.cleanup();
    }
  });

  test("the new report is written to as well: the play stops before a third round of tests, and the command it names goes on", async () => {
    t = await factoryAt("audit");
    const ran: string[] = [];
    const runner: Runner = { name: "scripted+", runStage: async (ctx) => {
      ran.push(ctx.stage);
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "audit" && ran.length < 4) change("verification.json", { note: `write ${ran.length}` });
      return r;
    } };
    const play = await advance(t.f, REF, { runner });
    expect(ran).toEqual(["audit", "verify", "audit"]);
    expect(play).toMatchObject({ stage: "verify", status: "blocked" });
    expect(play.statusMessage).toEndWith(`: gw retry ${NAME}`);
    expect(nextStep(t.f, play)).toMatchObject({ command: `gw retry ${NAME}` });
    resetForRetry(t.f, REF);
    expect(await advance(t.f, REF, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(ran).toEqual(["audit", "verify", "audit", "verify", "audit"]);
  });

  test("a folder where Build's snapshot.json goes is moved aside, not deleted, and Build finishes", async () => {
    t = await factoryAt("gate_b");
    rmSync(file("snapshot.json"));
    mkdirSync(file("snapshot.json"));
    put(join("snapshot.json", "kept.txt"), "mine");
    decideConfirmed(t.f, REF, { gate: "B", decision: "rejected", to: "build", comment: "write snapshot.json again for the draft as it is" });
    expect(await advance(t.f, REF, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
    const aside = readdirSync(playDir(t.f, REF)).filter((x) => x.startsWith("snapshot.json.aside-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(file(join(aside[0]!, "kept.txt")), "utf8")).toBe("mine");
  });

  test("build.json gone or unreadable when Audit ends: Audit doesn't pass, and the play names the way through Build", async () => {
    for (const [harm, says] of [[() => rmSync(file("build.json")), "is missing"], [() => put("build.json", "{"), "can't be read"]] as const) {
      t = await factoryAt("audit");
      const { runner } = during("audit", harm);
      const play = await advance(t.f, REF, { runner });
      expect(play).toMatchObject({ stage: "audit", status: "blocked", statusMessage: `Audit: build.json ${says}, and only Build writes it. To have Build write it again, and Verify and Audit run after it: ${RETRY}` });
      expect(play.auditedHashes).toBeUndefined();
      expect(nextStep(t.f, play)).toMatchObject({ action: "retry", command: RETRY });
      t.cleanup();
    }
  });

  test("build.json gone before Verify or Audit starts: neither agent runs, so nothing is paid for", async () => {
    for (const stage of ["verify", "audit"] as const) {
      t = await factoryAt("audit");
      savePlay(t.f, { ...now(), stage, status: "ready" });
      rmSync(file("build.json"));
      const { ran, runner } = during("", () => {});
      const play = await advance(t.f, REF, { runner });
      expect(ran).toEqual([]);
      expect(play).toMatchObject({ stage, status: "blocked" });
      expect(play.statusMessage).toEndWith(RETRY);
      expect(nextStep(t.f, play)).toMatchObject({ action: "retry", command: RETRY });
      t.cleanup();
    }
  });

  test("a play from an older gw stopped at Audit, with build.json gone: no ruling is recorded", async () => {
    t = await factoryAt("audit");
    fromOlder(await advance(t.f, REF, { runner: auditing(HUMAN) }));
    rmSync(file("build.json"));
    expect(() => acceptFindings(t.f, REF, { comment: "Send it as Sam", by: "sam" })).toThrow(`build.json is missing, and only Build writes it. To have Build write it again, and Verify and Audit run after it: ${RETRY}`);
    expect(now()).toMatchObject({ stage: "audit", status: "manual" });
    expect(now().accepted).toBeUndefined();
  });
});

describe("the other files of Gate B's review", () => {
  test("every screen says it before anything else, beside a prompt too, and a review that can be approved says nothing", async () => {
    t = await factoryAt("gate_b");
    expect(JSON.stringify(gateBlock(t.f, now(), "B"))).not.toContain("Can't be approved");
    change("audit.json", { verdict: "changes_requested" });
    const block = gateBlock(t.f, now(), "B");
    expect(block.sections[0]!.id).toBe("first");
    expect(block.sections[0]!.lines[0]!.severity).toBe("bad");
    expect(block.sections[0]!.lines[0]!.text).toContain(COMMAND);
    expect(inShort(block).problem!.first).toStartWith("Can't be approved: audit.json changed after Audit passed");
  });

  test("one that is gone, or is a pipe: the refusal and the next step name the command that makes it again", async () => {
    const pipe = (name: string) => { rmSync(file(name)); expect(Bun.spawnSync(["mkfifo", file(name)]).exitCode).toBe(0); };
    for (const [name, to] of [["verification.md", "verify"], ["verification.json", "verify"], ["snapshot.json", "build"]] as const) {
      for (const [harm, says] of [[(x: string) => rmSync(file(x)), "is missing"], [pipe, "can't be read"]] as const) {
        t = await factoryAt("gate_b");
        show();
        harm(name);
        const said = refused();
        expect(said).toStartWith(`Gate B: nothing was approved, because ${name} ${says}`);
        const line = /again: (gw reject .*)$/.exec(said)![1]!;
        expect(line).toContain(` --gate B --to ${to} --comment "`);
        expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: line });
        t.cleanup();
      }
    }
  });

  test("verification.md gone: that command, pasted, leads to an approval", async () => {
    t = await factoryAt("gate_b");
    rmSync(file("verification.md"));
    expect(paste(nextStep(t.f, now()).command!)).toMatchObject({ code: 0 });
    show();
    expect(approve().decision).toBe("approved");
  });

  test("a file changed after the approval: a retry stops again, so the next step is the reopening, and pasted it leads to an approval", async () => {
    t = await factoryAt("gate_b");
    approve(show());
    change("audit.json", { findings: [] });
    const line = `gw reopen ${NAME} --gate B --comment "the reviewed files changed after the approval: change nothing in the draft, and run the tests again"`;
    for (let i = 0; i < 2; i++) {
      const play = await advance(t.f, REF, { runner: scripted });
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(play.statusMessage).toEndWith(line);
      expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command: line });
      if (!i) resetForRetry(t.f, REF);
    }
    expect(published()).toBe(false);
    expect(paste(line)).toMatchObject({ code: 0 });
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
    show();
    expect(approve().decision).toBe("approved");
  });
});

describe("the record goes with the draft it is about", () => {
  test("a send-back and its new Audit: a new record, and an approval", async () => {
    t = await factoryAt("gate_b");
    put("audit.json", ASKS);
    show();
    refused();
    expect(paste(`${COMMAND} --no-run`)).toMatchObject({ code: 0 });
    expect(now()).toMatchObject({ stage: "verify", status: "ready" });
    expect(now().auditedHashes).toBeUndefined();
    expect(await advance(t.f, REF, { runner: scripted, maxSteps: 10 })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(auditProblem(t.f, now())).toBeNull();
    show();
    expect(approve().decision).toBe("approved");
  });

  test("with no build loop left, the same line also starts the fresh budget", async () => {
    t = await factoryAt("gate_b");
    fromOlder({ ...now(), buildLoops: t.f.config.maxBuildLoops });
    show();
    const line = `${COMMAND}; gw retry ${NAME} --from verify`;
    expect(refused()).toEndWith(`audited again: ${line}`);
    expect(paste(line)).toMatchObject({ code: 0 });
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 0 });
    expect(auditProblem(t.f, now())).toBeNull();
  });

  test("gw reopen, then a new Build, Verify and Audit", async () => {
    t = await factoryAt("gate_b");
    show();
    approve();
    savePlay(t.f, { ...now(), stage: "publish", status: "blocked" });
    reopenGate(t.f, REF, { gate: "B", comment: "call the sender Sam in every message" });
    expect(now().auditedHashes).toBeUndefined();
    const stop = await advance(t.f, REF, { runner: scripted, maxSteps: 10 });
    expect(stop).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(auditProblem(t.f, stop)).toBeNull();
  });
});

describe("a play from an older state file", () => {
  test("at Gate B it says it can't tell, and the command it prints, pasted, brings it back to a gate that can be approved", async () => {
    t = await factoryAt("gate_b");
    fromOlder();
    show();
    expect(refused()).toBe(`Gate B: nothing was approved, because Greenware has no record of audit.json, audit.md and build.json from when Audit passed, so it can't tell whether they changed since. To have the draft verified and audited again: ${COMMAND}`);
    expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: COMMAND });
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ where: "at Gate B", summary: "needs Verify and Audit again", command: COMMAND }]);
    expect(paste("gw recheck").out).toContain("1 play at Gate B needs Verify and Audit again:");
    expect(paste("gw show acme/p-01").out.replace(/\s+/g, " ")).toContain("it can't tell whether they changed since");
    expect(paste(COMMAND)).toMatchObject({ code: 0 });
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
    show();
    expect(approve().decision).toBe("approved");
  });

  test("stopped at Audit for a ruling: the person's ruling is on the files as they are, and Gate B can be approved", async () => {
    t = await factoryAt("audit");
    fromOlder(await advance(t.f, REF, { runner: auditing(HUMAN) }));
    acceptFindings(t.f, REF, { comment: "Send it as Sam", by: "sam" });
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
    show();
    expect(approve().decision).toBe("approved");
  });

  test("an approval a kill cut short isn't finished without the record, or on a changed file", async () => {
    for (const since of [() => fromOlder(), () => change("build.json", { workflowId: "wf_other" })]) {
      t = await factoryAt("gate_b");
      show();
      const before = now();
      approve();
      savePlay(t.f, before);
      since();
      const play = await advance(t.f, REF, { runner: scripted, maxSteps: 0 });
      expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(play.statusMessage).toMatch(/it no longer applies: Gate B: nothing was approved, because (Greenware has no record of audit\.json|build\.json changed)/);
      expect(loadApproval(t.f, REF, "B")).toMatchObject({ decision: "rejected", voided: expect.anything() });
      t.cleanup();
    }
  });
});
