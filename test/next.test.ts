import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { detailLines, nextFor } from "../src/cli/decide.ts";
import { boundTo, nextStep, renderNext, showFirst } from "../src/core/next.ts";
import { reportHash } from "../src/core/verify-evidence.ts";
import { createPlay, loadPlay, playDir, savePlay, setStatus } from "../src/core/play.ts";
import type { PlayState, StageId } from "../src/core/schemas.ts";
import { approvedAtGateA, auditedPlay, builtPlay, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory | null = null;
afterEach(() => {
  t?.cleanup();
  t = null;
});

function play(stage: StageId, status: PlayState["status"], message?: string, patch: Partial<PlayState> = {}): PlayState {
  t ??= tempFactory();
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: `p-${Math.random().toString(36).slice(2, 8)}` });
  if (stage === "verify" || stage === "audit") builtPlay(t.f, p);
  return setStatus(t.f, savePlay(t.f, { ...p, stage, ...patch }), status, message);
}

/** A play at Gate B with every file of its review there, and no verified report. */
function atGateB(patch: Partial<PlayState> = {}): PlayState {
  const p = play("gate_b", "gate", "Gate B", patch);
  for (const [name, text] of [["verification.json", "{}"], ["verification.md", "# Verification\n"]] as const) writeFileSync(join(playDir(t!.f, p), name), text);
  writeSignedRecord(t!.f, join(playDir(t!.f, p), "snapshot.json"), "snapshot.json", { play: `acme/${p.id}`, workflowId: "wf_1", snapshotId: "snap_1", takenAt: "2026-12-03T00:00:00.000Z", estimatedCredits: null });
  return savePlay(t!.f, auditedPlay(t!.f, p));
}

test("ready: run it detached (headless), or let its Herdr tab run it", () => {
  const p = play("decompose", "ready");
  expect(nextStep(t!.f, p)).toEqual({ action: "run", command: `gw run acme/${p.id} --detach`, needsHuman: false, reason: "ready to run; stages take minutes, so detach and wait" });
  t!.f.config.runner = "herdr";
  expect(nextStep(t!.f, p)).toMatchObject({ action: "open_tab", command: `gw herdr open acme/${p.id}`, needsHuman: false });
});

test("running with nobody behind it is stale: retry recovers it", () => {
  const p = play("research", "running", "Research (attempt 1)", { attempts: [{ stage: "research", attempt: 1, startedAt: new Date().toISOString(), errors: [], runner: "headless", owner: { pid: 999999, host: "elsewhere" } }] });
  const n = nextStep(t!.f, p);
  expect(n).toMatchObject({ action: "retry", command: `gw retry acme/${p.id}`, needsHuman: false });
  expect(n.reason).toContain("the gw process running Research is gone");
});

test("Clarify waits on the user's answers and never suggests --defaults", () => {
  const p = play("clarify", "waiting_human", "2 questions");
  const n = nextStep(t!.f, p);
  expect(n).toMatchObject({ action: "answer", command: `gw questions acme/${p.id}`, needsHuman: true });
  expect(n.reason).toContain(`gw answer acme/${p.id} Qn`);
  expect(JSON.stringify(n)).not.toContain("--defaults");
});

test("missing suppression lists are the user's to supply", () => {
  const p = play("plan", "waiting_human", "lists");
  const n = nextStep(t!.f, p);
  expect(n).toMatchObject({ action: "supply_list", needsHuman: true });
  expect(n.command).toBe("gw client suppression acme <name> --csv <file>");
  expect(n.reason).toContain("in their own terminal");
});

test("Gate A leads with a replan when the plan reuses an audience Clay doesn't have: approving it is refused", () => {
  const a = play("gate_a", "gate", "Gate A");
  writeFileSync(join(playDir(t!.f, a), "plan.md"), "# Plan\n");
  const missing = { name: "audseg_closedwon45d", origin: "existing", entityType: null, role: "source", expected: "~40 seeds", dsl: null, ast: null, error: "clay audiences get audseg_closedwon45d failed (exit 6)", missing: true };
  writeFileSync(join(playDir(t!.f, a), "audience-counts.json"), JSON.stringify({ at: new Date().toISOString(), cuts: [missing] }));
  const n = nextStep(t!.f, loadPlay(t!.f, a));
  expect(n).toMatchObject({ action: "reject_gate", command: `gw reject acme/${a.id} --gate A --comment "<their words>"`, needsHuman: true, review: ["plan.md"] });
  expect(n.reason).toContain("audseg_closedwon45d");
  expect(n.reason).toContain("approving is refused");
  expect(n.alternatives ?? []).toEqual([]);

  // Once the counts find it (the audience was restored, or the replan picked one that exists), approval leads again.
  writeFileSync(join(playDir(t!.f, a), "audience-counts.json"), JSON.stringify({ at: new Date().toISOString(), cuts: [{ ...missing, entityType: "companies", dsl: 40, error: undefined, missing: undefined }] }));
  expect(nextStep(t!.f, loadPlay(t!.f, a))).toMatchObject({ action: "approve_gate" });
});

test("gates are the user's decision: review files, approve or reject; rulings go in --comment", () => {
  const a = play("gate_a", "gate", "Gate A");
  writeFileSync(join(playDir(t!.f, a), "plan.md"), "# Plan\n");
  const n = nextStep(t!.f, a);
  expect(n).toMatchObject({ action: "approve_gate", command: `gw approve acme/${a.id} --gate A`, needsHuman: true, review: ["plan.md"] });
  expect(n.reason).toStartWith("Gate A is the user's decision");
  expect(n.alternatives![0]).toMatchObject({ action: "reject_gate", command: `gw reject acme/${a.id} --gate A --comment "<their words>"`, needsHuman: true });

  writeFileSync(join(playDir(t!.f, a), "needs-ruling.md"), "1. Which CRM field?\n");
  const r = nextStep(t!.f, loadPlay(t!.f, a));
  expect(r).toMatchObject({ action: "rule", command: `gw approve acme/${a.id} --gate A --comment "<the user's rulings>"`, needsHuman: true });
  expect(r.review).toContain("needs-ruling.md");
  expect(r.alternatives![0]!.command).toBe(`gw reject acme/${a.id} --gate A --comment "<the user's rulings>"`);

  const unverified = atGateB();
  expect(nextStep(t!.f, unverified)).toMatchObject({ action: "reject_gate", command: `gw reject acme/${unverified.id} --gate B --to verify --comment "<why>"`, needsHuman: true });
  const b = play("gate_b", "gate", "Gate B");
  const checks = ["A1", "A2", "A3"];
  writeFileSync(join(playDir(t!.f, b), "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: `acme/${b.id}`, assertions: checks.map((id) => ({ id, statement: "Customers go to their CSM", kind: "deterministic", evidence: "run", tool: "gw clay workflows test-data run", pathNode: "Rep task", status: "pending" })) }));
  approvedAtGateA(t!.f, b);
  writeFileSync(join(playDir(t!.f, b), "verification.json"), JSON.stringify({ snapshotId: "snap_1", realRecordsTested: 0, runs: [], verdicts: checks.map((id) => ({ id, status: "passed", confirmedBy: "records", evidence: "x" })) }));
  writeSignedRecord(t!.f, join(playDir(t!.f, b), "snapshot.json"), "snapshot.json", { play: `acme/${b.id}`, workflowId: "wf_1", snapshotId: "snap_1", takenAt: "2026-12-03T00:00:00.000Z", estimatedCredits: null });
  writeFileSync(join(playDir(t!.f, b), "verification.md"), "# Verification\n");
  const verified = savePlay(t!.f, auditedPlay(t!.f, { ...b, verifiedReportHash: reportHash(t!.f, b) }));
  const nb = nextStep(t!.f, verified);
  expect(nb).toMatchObject({ action: "approve_gate", command: `gw approve acme/${b.id} --gate B --ack-no-standards`, needsHuman: true });
  expect(nb.reason).toContain("Gate B is the user's decision (approving publishes snapshot snap_1)");
  expect(nb.reason).toContain("every assertion that isn't confirmed on real records");
});

test("manual and blocked plays: accept or reopen at Verify/Audit, reword a non-workflow, re-approve Gate A, else fix and retry", () => {
  const v = play("verify", "manual", "A3 needs a person");
  expect(nextStep(t!.f, v)).toMatchObject({ action: "accept_or_reopen", command: `gw accept acme/${v.id} --comment "<their words>"`, needsHuman: true });
  expect(nextStep(t!.f, v).alternatives!.map((x) => x.command)).toEqual([`gw reopen acme/${v.id} --gate A --comment "<their ruling>"`, `gw retry acme/${v.id}`]);

  const d = play("decompose", "manual", "This reads as a one off search, not a workflow. Rephrase the idea or run it outside the factory.");
  expect(nextStep(t!.f, d)).toMatchObject({ action: "reword", command: `gw idea acme "<new ask>"`, needsHuman: true });

  const g = play("build", "blocked", "Gate A approval is missing or the approved spec, contract or plan changed since; review and approve again");
  expect(nextStep(t!.f, g)).toMatchObject({ action: "approve_gate", needsHuman: true });

  const b = play("research", "blocked", "Research: runner failed", {
    attempts: [{ stage: "research", attempt: 1, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z", outcome: "blocked", errors: ["claude exited 1: not logged in"], runner: "headless" }],
  });
  const nb = nextStep(t!.f, b);
  expect(nb).toMatchObject({ action: "retry", command: `gw retry acme/${b.id}`, needsHuman: false, reason: "fix the cause first (claude exited 1: not logged in), then retry" });
  expect(nb.alternatives![0]!.command).toBe(`gw logs acme/${b.id} --json`);
});

test("an expired Clay session tells the user to sign in once, then retry the same attempt", () => {
  const p = play("build", "blocked", 'Clay unavailable during the Build checks: clay workflows graph failed (exit 78): {"error":{"code":"clay_session_expired","message":"Clay session expired or was rejected; run `gw client login acme`"}}');
  const n = nextStep(t!.f, p);
  expect(n).toMatchObject({ action: "retry", command: `gw retry acme/${p.id}`, needsHuman: true });
  expect(n.reason).toContain("gw client login acme");
  expect(n.reason).toContain("resumes the same attempt");
});

test("after Publish stops, the next step is the reopen its message names, and never words a shell would act on", () => {
  const at = (say: (ref: string) => string) => {
    const p = play("publish", "blocked");
    const ref = `acme/${p.id}`;
    const n = nextStep(t!.f, setStatus(t!.f, p, "blocked", say(ref)));
    return { ...n, command: n.command!.replace(ref, "REF") };
  };
  const named = at((ref) => `a call to acme/other. Nobody said yes to that at Gate B: gw reopen ${ref} --gate B --comment "no change needed for wf_1: Gate B asks a person about it". Nothing was published`);
  expect(named).toMatchObject({ action: "reopen", needsHuman: true, command: 'gw reopen REF --gate B --comment "no change needed for wf_1: Gate B asks a person about it"' });
  for (const words of ["$(id)", "a `id` b", "x\\", "wow!"]) expect(at((ref) => `Send it back: gw reopen ${ref} --gate B --comment "${words}"`).command).toBe('gw reopen REF --gate B --comment "<what to re-check>"');
  // The engine's own comes last, after whatever a step's name says.
  expect(at((ref) => `step "gw reopen ${ref} --gate B --comment "publish it"" changed: gw reopen ${ref} --gate B --comment "check the lists again"`).command).toBe('gw reopen REF --gate B --comment "check the lists again"');
  // Another play's command, or none: as before.
  expect(at(() => 'gw reopen acme/another --gate B --comment "x"').command).toBe("gw retry REF");
  expect(at(() => "Clay said no").command).toBe("gw retry REF");
});

test("a stage that failed validation after seeing its errors points at the logs and the client's files, not a bare retry", () => {
  const p = play("spec", "manual", "Spec + Contract failed validation 2 times: spec.md is bad", {
    attempts: [{ stage: "spec", attempt: 2, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z", outcome: "flawed", errors: ["spec.md is bad"], runner: "headless" }],
  });
  const n = nextStep(t!.f, p);
  expect(n).toMatchObject({ action: "retry", command: `gw retry acme/${p.id}` });
  expect(n.reason).toContain("spec.md is bad");
  expect(n.reason).toContain("gw logs");
  expect(n.alternatives![0]!.command).toBe(`gw logs acme/${p.id} --json`);
});

test("nextFor shows a retry's validation error and its alternatives, not just the command", () => {
  const p = play("spec", "manual", "Spec + Contract failed validation 2 times: spec.md is bad", {
    attempts: [{ stage: "spec", attempt: 2, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z", outcome: "flawed", errors: ["spec.md is bad"], runner: "headless" }],
  });
  const line = nextFor(p, nextStep(t!.f, p), 80);
  expect(line.replace(/\s+/g, " ")).toContain("spec.md is bad");
  expect(line).toContain(`→ gw retry acme/${p.id}`);
  expect(line).toContain(`or gw logs acme/${p.id} --json`);
  for (const l of line.split("\n")) expect(l.length).toBeLessThanOrEqual(80);
});

test("Verify or Audit stopped on needs-a-human findings: sending them back to Build is an alternative", () => {
  const a = play("audit", "manual", "Needs a human: F2");
  writeFileSync(join(playDir(t!.f, a), "audit.json"), JSON.stringify({ verdict: "pass", findings: [{ area: "style", severity: "suggestion", finding: "x" }, { area: "prompts", severity: "needs_human", finding: "fit caps at 20" }] }));
  const n = nextStep(t!.f, loadPlay(t!.f, a));
  expect(n).toMatchObject({ action: "accept_or_reopen", command: `gw accept acme/${a.id} --comment "<their words>"` });
  expect(n.alternatives![0]).toMatchObject({ action: "fix_findings", command: `gw accept acme/${a.id} --fix all --comment "<their ruling>"`, needsHuman: true });
  expect(n.alternatives![0]!.reason).toContain("--fix F2 names some");
});

test("Audit stopped with Build-fixable and needs-a-human findings: one alternative sends only the Build-fixable ones (#160)", () => {
  const a = play("audit", "manual", "Needs a human: F2 · F3");
  writeFileSync(
    join(playDir(t!.f, a), "audit.json"),
    JSON.stringify({
      verdict: "changes_requested",
      findings: [
        { area: "prompts", severity: "blocker", finding: "no output schema", fix: "add one" },
        { area: "safety", severity: "needs_human", finding: "budget counts data credits only" },
        { area: "style", severity: "needs_human", finding: "pick the sender name" },
      ],
    }),
  );
  const n = nextStep(t!.f, loadPlay(t!.f, a));
  // The plain accept says what it rules on: every needs-a-human finding, while the Build-fixable one goes back either way.
  expect(n.reason).toContain("it accepts every needs-a-human finding (F2, F3), while the Build-fixable ones (F1) go back to Build either way");
  const only = n.alternatives!.find((x) => x.command?.includes("--fix F1 "))!;
  expect(only).toMatchObject({ action: "fix_findings", command: `gw accept acme/${a.id} --fix F1 --comment "<their ruling>"`, needsHuman: true });
  expect(only.reason).toContain("the needs-a-human findings (F2, F3) stay unruled");
});

test("an id that names both an unruled needs-a-human finding and a Build-fixable one is never offered as the fix that rules on nothing", () => {
  const v = play("verify", "manual", "Needs a human: A3", { unruled: [{ finding: "A3", stage: "verify", findingText: "Decide about held rows", snapshotId: null }] });
  writeFileSync(
    join(playDir(t!.f, v), "verification.json"),
    JSON.stringify({ snapshotId: "snap_1", realRecordsTested: 0, runs: [], verdicts: [{ id: "A3", status: "failed", evidence: "dropped", fix: "Hold them" }, { id: "A4", status: "failed", evidence: "x", fix: "Fix A4" }] }),
  );
  const n = nextStep(t!.f, loadPlay(t!.f, v));
  const only = n.alternatives!.filter((x) => x.reason.includes("send only the Build-fixable"));
  expect(only.map((x) => x.command)).toEqual([`gw accept acme/${v.id} --fix A4 --comment "<their ruling>"`]);
});

test("Gate B with a finding a --fix left unruled: next rejects to Verify for the ruling, never approves", () => {
  const b = atGateB({ unruled: [{ finding: "F2", stage: "audit", findingText: "[safety] budget counts data credits only", snapshotId: null }] });
  const n = nextStep(t!.f, b);
  expect(n).toMatchObject({ action: "reject_gate", command: `gw reject acme/${b.id} --gate B --to verify --comment "<why>"`, needsHuman: true });
  expect(n.reason).toContain("Audit F2 has no ruling");
});

test("stopped needs the person's OK to resume; done has nothing to run", () => {
  const s = play("plan", "stopped", "Stopped by sam: client paused");
  expect(nextStep(t!.f, s)).toEqual({ action: "resume", command: `gw retry acme/${s.id}`, needsHuman: true, reason: "a person stopped it (client paused); resume only with their OK" });
  const d = play("document", "done");
  expect(nextStep(t!.f, d)).toMatchObject({ action: "none", command: null, needsHuman: false });
  expect(renderNext(nextStep(t!.f, d))).toBe("next: done; read deliverables/README.md");
});

test("done points at gw export only when the built workflow has a [GREENWARE] result node", () => {
  const d = play("document", "done");
  const build = (nodes: string[]) => writeFileSync(join(playDir(t!.f, d), "build.json"), JSON.stringify({ workflowId: "wf_1", workflowName: "W", triggerIds: ["trg_1"], nodes: nodes.map((name, i) => ({ id: `n${i}`, name, nodeType: "code" })) }));
  build(["Score", "[GREENWARE] Play receipt"]);
  expect(renderNext(nextStep(t!.f, d))).toBe("next: done; read deliverables/README.md");
  build(["Score", "[GREENWARE] result"]);
  expect(renderNext(nextStep(t!.f, d))).toBe(`next: done; read deliverables/README.md; results: gw export acme/${d.id}`);
});

test("renderNext is one line: reason → command, alternatives after · or", () => {
  expect(renderNext({ action: "approve_gate", command: "gw approve a/b --gate A", needsHuman: true, reason: "R", alternatives: [{ action: "reject_gate", command: "gw reject a/b --gate A", needsHuman: true, reason: "changes" }] })).toBe(
    "next: R → gw approve a/b --gate A · or gw reject a/b --gate A (changes)",
  );
});

test("where the gate's review isn't shown, the next step is gw show: an approval stands only with the hash of what was shown", () => {
  const reject = { action: "reject_gate", command: "gw reject a/b --gate B", needsHuman: true, reason: "changes" } as const;
  const bare = { action: "approve_gate", command: 'gw approve a/b --gate B --ack-no-standards', needsHuman: true, reason: "R", alternatives: [reject, { ...reject, action: "approve_gate", command: "gw approve a/b --gate B --accept-unverified x" }] } as const;
  expect(showFirst({ ...bare, alternatives: [...bare.alternatives] })).toEqual({ ...bare, command: "gw show a/b", alternatives: [reject] });
  const seen = boundTo({ ...bare, alternatives: [reject] }, "abc");
  expect(seen.command).toEndWith(" --expect abc");
  expect(showFirst(seen)).toEqual(seen);
  expect(showFirst({ ...reject })).toEqual(reject);
});

test("a long gate message is shortened, but never by a line that names a flag the decision needs (ORCHID-799)", () => {
  const facts = [1, 2, 3, 4].map((n) => `fact ${n} about the tests`);
  const p = play("gate_b", "gate", ["Gate B: nothing confirmed", ...facts, "still live next to this one: approve with --ack-live wf_1", "one more fact"].join(" · "));
  const lines = detailLines(p, 200, 3).map((l) => l.replace(/\x1b\[\d+m/g, "").trim());
  expect(lines).toEqual([...facts.slice(0, 3).map((x) => `· ${x}`), "· still live next to this one: approve with --ack-live wf_1", `· 2 more: gw show acme/${p.id}`]);
  // What approving needs stands before how much was tested, however late the message says it; the way to test more stays too.
  const [tested, stopped] = ["Tested on a sample: 9 of the 4,000 people in the source.", "Testing stopped at the most records one round may test, with A4 not proven. To test it too and keep what is proven: gw test-more acme/x --credits 20"];
  const at = play("gate_b", "gate", ["Gate B: 2 of 4 checks", "It stopped at \"Enrich\"", tested, stopped, ...facts, '--accept-unverified "<reason>" required', "still live next to this one: approve with --ack-live wf_1"].join(" · "));
  expect(detailLines(at, 200, 3).map((l) => l.replace(/\x1b\[\d+m/g, "").trim())).toEqual([
    '· It stopped at "Enrich"', '· --accept-unverified "<reason>" required', "· still live next to this one: approve with --ack-live wf_1", `· ${tested}`, `· ${stopped}`, `· 4 more: gw show acme/${at.id}`,
  ]);
  // What failed is never one of "3 more", however late the message says it.
  const failing = ["1 failed: A3", "holdout A2 did not pass", "the plan compares with a list, which Publish refuses", "golive.md can't be applied as written", "holdout A2 had no gold data at Gate A", "holdout A2 has no gold: client decision", "Build recorded no Clay changes since the last rejection"];
  const late = play("gate_b", "gate", ["Gate B: 2 of 4 checks", ...facts, ...failing, "2 findings accepted by a person"].join(" · "));
  expect(detailLines(late, 200, 2).map((l) => l.replace(/\x1b\[\d+m/g, "").trim())).toEqual([...facts.slice(0, 2), ...failing].map((x) => `· ${x}`).concat(`· 3 more: gw show acme/${late.id}`));
  // How much was tested takes no other note's place: five notes and both lines are all there.
  const notes = ["1 finding accepted by a person", ...facts];
  const all = play("gate_b", "gate", ["Gate B: 2 of 4 checks", notes[0], tested, stopped, ...notes.slice(1)].join(" · "));
  expect(detailLines(all, 200, 5).map((l) => l.replace(/\x1b\[\d+m/g, "").trim()).sort()).toEqual([...notes, tested, stopped].map((x) => `· ${x}`).sort());
});
