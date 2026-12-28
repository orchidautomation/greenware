import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { asPerson } from "../src/cli/person.ts";
import { quietLines } from "../src/cli/check-quiet.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { liveListLines, sendingNow } from "../src/cli/suppression-save.ts";
import { checkAll } from "../src/core/check.ts";
import { draftMayStand, runPublish } from "../src/core/checks.ts";
import { draftEstimate } from "../src/core/credits.ts";
import { advance, refreshPendingFunctions, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { draftDrift, draftLists, readDraftFreeze } from "../src/core/freeze.ts";
import { type GateDecision, gateApprovalProblem, gateHash, loadApproval, reopenGate } from "../src/core/gates.ts";
import { idleLists, listEdits, listVerdicts, stepLists, stepScript, withCode } from "../src/core/held-lists.ts";
import { listInbox, playItems } from "../src/core/inbox.ts";
import { undeclared } from "../src/core/list-reads.ts";
import { keptDraftLines, keptDraftNow, keptDraftShort } from "../src/core/kept-draft.ts";
import { listInput, listPaths, listUse } from "../src/core/list-use.ts";
import { ListTests } from "../src/core/list-tests.ts";
import { docsFor } from "../src/cli/docs-links.ts";
import { humanNext } from "../src/cli/views.ts";
import { signRecord } from "../src/core/integrity.ts";
import type { GoLiveEdit } from "../src/core/golive.ts";
import { approveGoingLive, draftCalls, ListGuard, PersonNeeded, publishProblem, rememberYes } from "../src/core/live-lists.ts";
import { readMapSync, Reads } from "../src/core/live-starts.ts";
import { nextStep } from "../src/core/next.ts";
import { draftParts, partsChanged } from "../src/core/draft-parts.ts";
import { listsNow } from "../src/core/opt-outs.ts";
import { pausePath } from "../src/core/pause-record.ts";
import { pausePlay, previewResume } from "../src/core/pause.ts";
import { optOutLineErrors, optOutLines } from "../src/core/opt-out-lines.ts";
import { createPlay, loadPlay, type PlayRef, playDir, refString, savePlay } from "../src/core/play.ts";
import type { KeptDraft, PlayState } from "../src/core/schemas.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBlock } from "../src/core/gate-block.ts";
import { gateBReport, gateReviewLines as shownAtGate } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { readSuppressionCsv, saveSuppressionList, stepNamedFor, suppressionCode, suppressionListHash } from "../src/core/suppression.ts";
import { validateStage } from "../src/core/validate.ts";
import { reportHash } from "../src/core/verify-evidence.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { agreeing, approveShown, decideConfirmed as decideGate, decideShown, endShell, type TempFactory, tempFactory } from "./helpers.ts";
import { addWorkflow, clonePlay, editTwin, publishedPlay, republishWith, sendStep, signSnapshot, type TwinNode, twinState } from "./twin-post-publish.ts";

const gateReviewLines = (...of: Parameters<typeof shownAtGate>) => shownAtGate(...of).map((l) => ({ ...l, text: l.text.trim() })); // a gate indents what stands under a heading

// What is checked before a play goes live (ORCHID-762): the snapshot read is the play's own, a function play's opt-out
// lists are recorded and checked like a workflow's, and so are the lists of every workflow the draft calls.

setDefaultTimeout(60_000);
const scripted = new ScriptedRunner("lookalikes");
let live: TempFactory;
let fnBase: TempFactory;
let f: Factory;
/** A live workflow play, `acme/second`, whose workflow other drafts call. */
let second: { ref: PlayRef; workflowId: string };
/** `acme/mine`: a workflow play waiting at Gate B. */
const mine: PlayRef = { client: "acme", id: "mine" };
const copies: string[] = [];

beforeAll(async () => {
  live = tempFactory();
  const { ref } = await publishedPlay(live.f);
  second = clonePlay(live.f, ref, "second");
  createPlay(live.f, "acme", "lookalikes off last 45 days of closed-won, again", { id: "mine" });
  await advance(live.f, mine, { runner: scripted });
  acceptAllDefaults(live.f, mine);
  await advance(live.f, mine, { runner: scripted });
  decideGate(live.f, mine, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  expect((await advance(live.f, mine, { runner: scripted })).stage).toBe("gate_b");
  fnBase = tempFactory({ gold: true });
}, 180_000);
const copyOf = (base: TempFactory) => {
  const root = mkdtempSync(join(tmpdir(), "gw-publish-lists-"));
  copies.push(root);
  cpSync(base.f.root, root, { recursive: true });
  f = loadFactory(root);
};
beforeEach(() => copyOf(live));
afterAll(() => {
  live?.cleanup();
  fnBase?.cleanup();
  copies.forEach((x) => rmSync(x, { recursive: true, force: true }));
});

const file = (ref: PlayRef, name: string) => join(playDir(f, ref), name);
const text = (ref: PlayRef, name: string) => readFileSync(file(ref, name), "utf8");
const json = (ref: PlayRef, name: string) => JSON.parse(text(ref, name));
const said = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
const save = (...values: string[]) => saveSuppressionList(f, "acme", { name: "customers", kind: "email", values, skipped: 0, source: "c.csv" });
const code = () => readFileSync(join(f.root, "clients/acme/suppression/customers.py"), "utf8");
const builtWithIt = (of: PlayRef) => signSnapshot(f, of, (s) => void (s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! }));
const published = (id: string) => twinState(f).workflows[id]!.publishedSnapshotId;
/** `gw approve --gate B`, with everything but the calls settled. */
const approveB = (ref: PlayRef, more: Partial<GateDecision> = {}) => decideShown(f, ref, {
  gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data",
  ...(loadPlay(f, ref).deliverable === "workflow" ? { ackNoStandards: true, ackLive: Object.keys(twinState(f).workflows) } : {}), ...more,
});

/* The snapshot a play reads is its own. */

test("a snapshot of another play, workflow or version stops every reader, names the file and says the way back", async () => {
  const own = text(mine, "snapshot.json");
  const at = file(mine, "snapshot.json");
  const wrong: Array<[string, () => void, string]> = [
    ["another play's", () => copyFileSync(file(second.ref, "snapshot.json"), at), "is acme/second's, not its own"],
    ["another workflow's", () => signSnapshot(f, mine, (s) => void (s.workflowId = second.workflowId)), `of the workflow ${second.workflowId}`],
    ["another version's", () => signSnapshot(f, mine, (s) => void (s.snapshotId = "snap_earlier")), "of the version snap_earlier"],
    ["an earlier Build's", () => signSnapshot(f, mine, (s) => void (s.takenAt = "2026-01-01T00:00:00.000Z")), "was written 2026-01-01T00:00:00.000Z"],
  ];
  const back = 'gw reject acme/mine --gate B --to build --comment "build it again and record the draft"';
  for (const [, swap, why] of wrong) {
    writeFileSync(at, own);
    swap();
    // Read directly, approved at Gate B, and shown.
    for (const refusal of [said(() => snapshotOf(f, mine)), said(() => approveB(mine)), gateBReport(f, loadPlay(f, mine)).problems.join("\n")]) {
      expect(refusal).toContain(why);
      expect(refusal).toContain(at);
      expect(refusal).toContain(back);
    }
    expect(nextStep(f, loadPlay(f, mine))).toMatchObject({ action: "reject_gate", command: back, reason: expect.stringContaining(why) });
    // An unknown cost, not the plan's figure in its place.
    expect(draftEstimate(f, mine)).toMatchObject({ total: null, problem: expect.stringContaining(why) });
    expect(existsSync(file(mine, "approvals/B.json"))).toBe(false);
  }
  // The way back works: Build records its own draft again, without a change to make, and the play reaches Gate B.
  decideGate(f, mine, { gate: "B", decision: "rejected", comment: "build it again and record the draft" });
  expect((await advance(f, mine, { runner: scripted })).stage).toBe("gate_b");
  expect(snapshotOf(f, mine)!.play).toBe("acme/mine");
});

test("the stages after Build stop on a snapshot that isn't the play's, before an agent or Publish runs", async () => {
  approveB(mine);
  const own = text(mine, "snapshot.json");
  copyFileSync(file(second.ref, "snapshot.json"), file(mine, "snapshot.json"));
  const workflowId = JSON.parse(own).workflowId as string;
  expect(gateApprovalProblem(f, mine, "B")).toContain("is acme/second's, not its own");
  expect(await advance(f, mine, { runner: scripted })).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining('gw reopen acme/mine --gate B --comment "build it again and record the draft"') });
  expect(published(workflowId)).toBeNull();
  const never: Runner = { name: "never", runStage: () => Promise.reject(new Error("an agent ran")) };
  for (const stage of ["verify", "audit"] as const) {
    savePlay(f, { ...loadPlay(f, mine), stage, status: "ready" });
    expect(await advance(f, mine, { runner: never })).toMatchObject({ stage, status: "blocked", statusMessage: expect.stringContaining("gw retry acme/mine --from build") });
  }
  // Its own again, it goes on.
  writeFileSync(file(mine, "snapshot.json"), own);
  savePlay(f, { ...loadPlay(f, mine), stage: "publish", status: "ready" });
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
  // The tested version, with golive.md's edits in a version of their own.
  expect(json(mine, "published.json").goLive.testedSnapshotId).toBe(JSON.parse(own).snapshotId);
  expect(published(workflowId)).toBe(json(mine, "published.json").publishedSnapshotId);
});

test("a play whose signed state doesn't name its draft, built by an earlier gw, still reads its own snapshot", async () => {
  const forget = () => savePlay(f, { ...loadPlay(f, mine), builtDraft: undefined });
  forget();
  expect(snapshotOf(f, mine)!.play).toBe("acme/mine");
  approveB(mine);
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
  expect(snapshotOf(f, mine)!.play).toBe("acme/mine");
  // Published, its record of what went live tells another version or workflow apart.
  const own = text(mine, "snapshot.json");
  signSnapshot(f, mine, (s) => void (s.snapshotId = "snap_later"));
  expect(said(() => snapshotOf(f, mine))).toContain("of the version snap_later");
  writeFileSync(file(mine, "snapshot.json"), own);
  signSnapshot(f, mine, (s) => void (s.workflowId = second.workflowId));
  expect(said(() => snapshotOf(f, mine))).toContain("backup or git history");
});

/* The workflows a draft calls. */

/** A step of `acme/mine`'s draft that calls a workflow. */
const calls = (id: string, step: Record<string, unknown> = { nodeType: "subworkflow_call", subworkflowId: id }) => editTwin(f, (s) => {
  s.workflows[snapshotOf(f, mine)!.workflowId]!.nodes.push({ id: `nd_call_${id}`, name: "Hand over", nodeType: "tool", incomingEdges: [], ...step } as never);
});
/** The draft as it is now is the one Build recorded: `calls` added its step in Build, not after it. */
const asBuilt = () => {
  const live = readDraftFreeze(f, mine, snapshotOf(f, mine)!.workflowId, "human");
  if (typeof live === "string") throw new Error(live);
  signSnapshot(f, mine, (s) => void (s.draftNodes = live.draftNodes));
  savePlay(f, { ...loadPlay(f, mine), verifiedReportHash: reportHash(f, mine) });
};
const oldList = (of: PlayRef) => {
  save("a@old.example");
  builtWithIt(of);
  save("b@optedout.example");
};

test("Gate B and Publish refuse a draft that calls a play on an old opt-out list, directly or through another workflow", async () => {
  save("a@old.example");
  builtWithIt(second.ref);
  calls(second.workflowId);
  const wf = snapshotOf(f, mine)!.workflowId;
  // Current: nothing to ask. Changed after the approval: Publish sends nothing.
  expect(approveB(mine).uncheckedCalls).toBeUndefined();
  save("b@optedout.example");
  const stopped = await advance(f, mine, { runner: scripted });
  expect(stopped).toMatchObject({ stage: "publish", status: "blocked" });
  expect(stopped.statusMessage).toContain('acme/second: an opt-out list changed since it went live ("customers")');
  expect(stopped.statusMessage).toContain('gw reopen acme/mine --gate B --comment "call the updated workflow"');
  expect(stopped.statusMessage).toContain("Nothing was published");
  expect(nextStep(f, stopped)).toMatchObject({ action: "reopen", command: 'gw reopen acme/mine --gate B --comment "call the updated workflow"', needsHuman: true });
  expect(published(wf)).toBeNull();
});

test("at Gate B a called play's old list refuses the approval, whatever a person answers, also two calls away", () => {
  oldList(second.ref);
  addWorkflow(f, "wf_between", "Hand over leads", { calls: second.workflowId });
  calls("wf_between");
  for (const agreed of [undefined, "0".repeat(64)]) {
    const refusal = said(() => approveB(mine, { agreed }));
    expect(refusal).toContain("acme/second: an opt-out list changed");
    expect(refusal).toContain('gw reject acme/mine --gate B --to build --comment "call the updated workflow"');
    expect(refusal).toContain("Nothing was approved");
  }
  expect(existsSync(file(mine, "approvals/B.json"))).toBe(false);
});

test("a called workflow nobody here made is named and asked about at a terminal, and the yes is kept for Publish", async () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  asBuilt();
  const why = '"Their enrichment" (wf_theirs) wasn\'t made by a play here';
  const need = (() => { try { approveB(mine); } catch (e) { return e; } })() as PersonNeeded;
  expect(need).toBeInstanceOf(PersonNeeded);
  expect(need.lines.join(" ")).toContain(why);
  // No terminal: refused. A no: nothing is approved.
  const asked: string[] = [];
  const at = (tty: boolean, answer: string) => ({ tty, print: () => {}, ask: () => ({ question: async (q: string) => (asked.push(q), answer), close: () => {} }) });
  expect(asPerson((agreed) => approveB(mine, { agreed }), at(false, "y"))).rejects.toThrow("at a terminal");
  expect(await asPerson((agreed) => approveB(mine, { agreed }), at(true, "n"))).toBeNull();
  expect(asked).toEqual([expect.stringContaining("Did you check those opt-out lists yourself")]);
  expect(loadApproval(f, mine, "B")).toBeNull();
  const approval = (await asPerson((agreed) => approveB(mine, { agreed }), at(true, "y")))!;
  expect(approval.uncheckedCalls).toEqual([{ id: "wf_theirs", why, version: "snap_wf_theirs", lists: {} }]);
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
});

test("Publish refuses a call nobody could check that the approval doesn't name, and one it can't read about", async () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  const { uncheckedCalls: _yes, ...rest } = agreeing((agreed) => approveB(mine, { agreed }));
  const { mac: _mac, ...approval } = rest as typeof rest & { mac?: string };
  writeFileSync(file(mine, "approvals/B.json"), JSON.stringify(signRecord(f.root, approval)));
  rmSync(join(f.root, ".greenware/list-checks"), { recursive: true }); // as an earlier gw left it
  savePlay(f, { ...loadPlay(f, mine), status: "running" });
  expect(runPublish(f, loadPlay(f, mine))).toMatchObject({ ok: false, error: expect.stringContaining("Nobody said yes to that at Gate B") });
  injectFault(f.root, { command: "workflows list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 1 });
  expect(runPublish(f, loadPlay(f, mine))).toMatchObject({ ok: false, error: expect.stringContaining("couldn't read what this workflow calls") });
  expect(published(snapshotOf(f, mine)!.workflowId)).toBeNull();
});

test("the gates popup asks the same question, and a yes there approves", async () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  const popup = async (answer: string) => {
    const asked: string[] = [];
    const log = console.log;
    console.log = () => {};
    try {
      await gatesPopup(f, { asker: { close: () => {}, question: async (q) => {
        asked.push(q);
        if (asked.length > 12) return null;
        return q.includes("opt-out lists") ? answer : q.startsWith("Type accept") ? "accept" : /type keep/i.test(q) ? "keep" : q.includes("no standards") ? "no standards" : asked.length === 1 ? "approve" : null;
      } } });
    } finally {
      console.log = log;
    }
    return asked.filter((q) => q.includes("opt-out lists"));
  };
  expect(await popup("n")).toHaveLength(1);
  expect(loadApproval(f, mine, "B")).toBeNull();
  expect(await popup("y")).toHaveLength(1);
  expect(loadApproval(f, mine, "B")!.uncheckedCalls).toMatchObject([{ id: "wf_theirs" }]);
});

test("a workflow a go-live edit makes the draft call is checked too", () => {
  oldList(second.ref);
  const wf = snapshotOf(f, mine)!.workflowId;
  const edit: GoLiveEdit = { line: 1, target: { kind: "node", name: "Hand over" }, path: ["nodeConfig", "subworkflowId"], from: "wf_test", to: second.workflowId };
  expect(draftCalls(f, mine, "a test", wf)).toEqual({ blocked: [], unchecked: [], paused: [] });
  expect(draftCalls(f, mine, "a test", wf, [edit]).blocked).toMatchObject([{ ref: "acme/second" }]);
});

test("a table function is no play, so calling one asks nothing", () => {
  calls("t_enrich", { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_enrich" }] });
  expect(approveB(mine).uncheckedCalls).toBeUndefined();
});

/* Function and routine plays. */

const fn: PlayRef = { client: "acme", id: "fn" };
/** A step after the last one that holds the list as `code` gives it. `inGroup`: it becomes part of the function. */
interface ListStep {
  /** Undefined: Clay doesn't show it. */
  code: () => string | undefined;
  inGroup: boolean;
  name?: string;
  /** The steps after it, which act on the answer; undefined: a rule step leaves the person out. Null: there are none. */
  then?: Then | null;
  /** What the step before it gives as the email, in Python; undefined: one of the row's domain. */
  email?: string;
  /** Runs before Build's steps are added. */
  prepare?: () => unknown;
  /** What runs before it, when that isn't the step that has the email. */
  after?: Record<string, unknown>;
  /** Its inputSchema; undefined: the email and domain of the step before it. */
  inputs?: Record<string, unknown>;
}
/** The steps after the list step `from`. `back`: the step before it, which has the person. */
type Then = (from: string, back: string) => Array<{ id: string; name: string; nodeType: string } & Record<string, unknown>>;
const clear = (from: string, sourcePath = "$.clear") => ({ type: "boolean", sourceNodeId: from, sourcePath });
const domainOf = (back: string) => ({ type: "string", sourceNodeId: back, sourcePath: "$.domain" });
/** The shape the Build prompt gives for a function: a rule on the answer, and a last step of their own for whoever it doesn't clear. */
const leavesOut: Then = (from, back) => [
  { id: "nd_rule", name: "Cleared by the opt-out list?", nodeType: "conditional", conditionalMode: "rules", inputSchema: { clear: clear(from) }, incomingEdges: [{ sourceNode: from }],
    rulesConditionalConfig: { rules: [{ id: "clear", name: "Not on the list", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["clear"], operator: "True" }] } }] } },
  { id: "nd_act", name: "Give it back", nodeType: "code", code: 'def handler(context):\n    return {"domain": context.get_input("domain")}\n', outputSchema: { domain: { type: "string", description: "domain" } }, inputSchema: { domain: domainOf(back) }, incomingEdges: [{ sourceNode: "nd_rule", ruleId: "clear" }] },
  { id: "nd_out", name: "Stopped by the opt-out list", nodeType: "code", code: 'def handler(context):\n    return {"clear": False, "suppressed": context.get_input("suppressed") is True, "reason": context.get_input("reason") or "no answer"}\n',
    outputSchema: { clear: { type: "boolean", description: "clear" }, suppressed: { type: "boolean", description: "suppressed" }, reason: { type: "string", description: "reason" } }, inputSchema: { suppressed: clear(from, "$.suppressed"), reason: { type: "string", sourceNodeId: from, sourcePath: "$.reason" } }, incomingEdges: [{ sourceNode: "nd_rule", isDefaultRoute: true }] },
];
/** A code step after the list step instead. */
const inCode = (code: string, more: Record<string, unknown> = {}): Then => (from, back) => [
  { id: "nd_act", name: "Leave them out", nodeType: "code", code, outputSchema: { domain: { type: "string", description: "domain" } }, incomingEdges: [{ sourceNode: from }], inputSchema: { clear: clear(from), domain: domainOf(back) }, ...more },
];
/** One that says itself whom it leaves out. */
const earlyReturn = inCode('def handler(context):\n    if not context.get_input("clear"):\n        return {"domain": None}\n    return {"domain": context.get_input("domain")}\n');
/**
 * Clay runs a step whose code it doesn't show, and simulated Clay can't: the step has its code while Verify's agent runs
 * the test rows, and nowhere else.
 */
async function runsHidden<T>(step: Pick<ListStep, "code">, stage: string, run: () => Promise<T>): Promise<T> {
  return stage === "verify" ? withoutSending(() => (step.code() === undefined ? showingCode(run) : run())) : run();
}
/** No test may run a step that sends, or that may (test-guard.ts), so Verify's rows run on one in its place that does nothing. */
async function withoutSending<T>(run: () => Promise<T>): Promise<T> {
  const sends = (n: TwinNode) => (n.id === "nd_fit" && !["code", "conditional"].includes(n.nodeType)) || (n.id === "nd_odd" && JSON.stringify(n.tools ?? []).includes("add-lead-to-campaign"));
  const was = new Map<string, TwinNode>();
  editTwin(f, (s) => {
    for (const w of Object.values(s.workflows)) w.nodes = w.nodes.map((n) => (sends(n) ? (was.set(n.id, n), { id: n.id, name: n.name, nodeType: "code", inputSchema: {}, outputSchema: {}, code: "def handler(context):\n    return {}\n", incomingEdges: n.incomingEdges }) : n));
  });
  try {
    return await run();
  } finally {
    if (was.size) editTwin(f, (s) => {
      for (const w of Object.values(s.workflows)) w.nodes = w.nodes.map((n) => was.get(n.id) ?? n);
    });
  }
}
async function showingCode<T>(run: () => Promise<T>): Promise<T> {
  const put = (value: string | undefined) => editTwin(f, (s) => {
    for (const w of Object.values(s.workflows)) for (const n of w.nodes) if (n.id === "nd_list") n.code = value;
  });
  put(suppressionCode(list));
  try {
    return await run();
  } finally {
    put(undefined);
  }
}
const hidden: ListStep = { code: () => undefined, inGroup: true, then: earlyReturn };
const listStep = (step: Pick<ListStep, "code" | "name" | "inputs">, back: string) => ({ id: "nd_list", name: step.name ?? "[GREENWARE] suppress: customers", nodeType: "code", code: step.code(), inputSchema: step.inputs ?? { email: { type: "string", sourceNodeId: back, sourcePath: "$.email" }, domain: domainOf(back) }, outputSchema: { clear: { type: "boolean", description: "clear" }, suppressed: { type: "boolean", description: "suppressed" }, reason: { type: "string", description: "reason" }, key: { type: "string", description: "key" } }, incomingEdges: [{ sourceNode: back }] });
/** The step before the list step: it returns the one email the list looks up. */
const finds = (back: string, email = '"reader@" + domain') => ({ id: "nd_who", name: "Find the email", nodeType: "code", code: 'def handler(context):\n    domain = context.get_input("domain") or "new.example"\n    return {"email": EMAIL, "domain": domain}\n'.replace("EMAIL", email), outputSchema: { email: { type: "string", description: "email" }, domain: { type: "string", description: "domain" } }, inputSchema: { domain: domainOf(back) }, incomingEdges: [{ sourceNode: back }] });
/** What Gate B says the list looked up, for a list step pinned to that one. */
const BY = ', by $.email of "Find the email"';
const ADDED = /^nd_(?:who|list|rule|act|out|fit|odd)$/;
const inBuild = (n: { id: string; name: string; nodeType: string }) => ({ id: n.id, name: n.name, nodeType: n.nodeType });
/** Build, and then the step it added for the list, before the engine checks the draft. */
const building = (kind: "function" | "routine", step: ListStep | null): Runner => {
  const inner = new ScriptedRunner(kind);
  return { name: "scripted", async runStage(ctx) {
    const r = await runsHidden(step ?? { code: () => "" }, ctx.stage, () => inner.runStage(ctx));
    if (ctx.stage !== "build" || !step) return r;
    const build = json(fn, "build.json");
    const back = build.nodes.at(-1).id as string;
    step.prepare?.();
    const added = [finds(back, step.email), { ...listStep(step, "nd_who"), ...step.after }, ...(step.then === null ? [] : (step.then ?? leavesOut)("nd_list", "nd_who"))];
    editTwin(f, (s) => {
      const w = s.workflows[build.workflowId]! as unknown as { nodes: Array<Record<string, unknown>>; groups: Array<{ id: string; nodeIds: string[] }> };
      w.nodes = [...w.nodes.filter((n) => !ADDED.test(String(n.id))), ...added];
      const group = w.groups.find((g) => g.id === build.functionGroupId)!;
      if (step.inGroup) group.nodeIds = [...group.nodeIds, ...added.map((x) => x.id)];
    });
    if (step.inGroup) writeFileSync(file(fn, "build.json"), JSON.stringify({ ...build, nodes: [...build.nodes, ...added.map(inBuild)] }));
    return r;
  } };
};
const holding: ListStep = { code, inGroup: true };
/** A function (or routine) play up to Gate B, whose spec may name the list. */
async function functionAtGateB(step: ListStep | null, opts: { names?: boolean; scope?: string; kind?: "function" | "routine"; unsaved?: boolean } = {}) {
  const kind = opts.kind ?? "function";
  copyOf(fnBase);
  if (!opts.unsaved) save("a@old.example");
  createPlay(f, "acme", kind === "function" ? "Normalize incoming domains as a reusable function" : "Normalize domains as a routine", { id: "fn" });
  const runner = building(kind, step);
  expect((await advance(f, fn, { runner })).stage).toBe("gate_a");
  const inScope = opts.scope ?? (opts.names ? "Opt-out list: `suppression/customers`" : null);
  if (inScope) writeFileSync(file(fn, "spec.md"), text(fn, "spec.md").replace("## Acceptance criteria", `${inScope}\n## Acceptance criteria`));
  decideGate(f, fn, { gate: "A", decision: "approved" });
  const play = await advance(f, fn, { runner });
  return { runner, play };
}
const made = () => Object.values(twinState(f).workflows).filter((w) => (w as unknown as { type?: string }).type === "subworkflow");

test("Build records which version of each opt-out list a function holds, and refuses one it should hold and doesn't", async () => {
  const none = await functionAtGateB(null);
  expect(none.play.stage).toBe("gate_b");
  expect(json(fn, "snapshot.json").suppressionHashes).toEqual({});
  const held = await functionAtGateB(holding, { names: true });
  expect(held.play.stage).toBe("gate_b");
  expect(json(fn, "snapshot.json").suppressionHashes).toEqual({ customers: suppressionListHash(f, "acme", "customers")! });
  const missing = await functionAtGateB(null, { names: true });
  expect(missing.play).toMatchObject({ stage: "build", status: "manual" });
  expect(missing.play.attempts.at(-1)!.errors[0]).toContain('spec.md says the function applies the opt-out list "customers", and no step of it holds it');
  // The same step left outside the group isn't in the function.
  const outside = await functionAtGateB({ code, inGroup: false }, { names: true });
  expect(outside.play.attempts.at(-1)!.errors[0]).toContain("no step of it holds it");
  const changed = await functionAtGateB({ code: () => `${code()}\n# and one more`, inGroup: true });
  expect(changed.play.attempts.at(-1)!.errors[0]).toContain("holds other code than clients/acme/suppression/customers.py as it is saved now");
});

test("a list saved after a function's Gate B approval, that the function doesn't hold, makes nothing and goes back to Gate B", async () => {
  const { runner } = await functionAtGateB(null);
  approveB(fn);
  save("b@optedout.example");
  const back = await advance(f, fn, { runner });
  expect(back).toMatchObject({ stage: "gate_b", status: "gate", statusMessage: expect.stringContaining("this function doesn't apply every saved opt-out list, and since you approved, customers was saved again") });
  expect(made()).toEqual([]);
  // Shown now, so a yes covers it.
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
});

test("a list saved while Publish is at work on a function makes nothing and goes back to Gate B, whether the function holds it or not", async () => {
  for (const holds of [false, true]) {
    const { runner } = await functionAtGateB(holds ? { code, inGroup: true } : null);
    approveB(fn);
    const made0 = made().length;
    const real = ClayTwin.prototype.exec;
    let saved = false;
    // The last read before the call that makes it.
    const spy = spyOn(ClayTwin.prototype, "exec").mockImplementation(function (this: ClayTwin, args: string[], ...rest) {
      const r = real.call(this, args, ...rest);
      if (!saved && args.slice(0, 3).join(" ") === "workflows snapshots list" && loadPlay(f, fn).stage === "publish") {
        saved = true;
        save("during@optedout.example");
      }
      return r;
    });
    try {
      const back = await advance(f, fn, { runner });
      expect([holds, saved, made().length - made0]).toEqual([holds, true, 0]);
      expect(back).toMatchObject({ stage: "gate_b", status: "gate", statusMessage: expect.stringContaining(holds ? "the saved opt-out list customers changed after Build" : "customers was saved again") });
      expect(nextStep(f, back).command).toStartWith(holds ? `gw reject ${refString(fn)} --gate B --comment "rebuild with updated customers suppression list"` : `gw approve ${refString(fn)} --gate B`);
    } finally {
      spy.mockRestore();
    }
  }
});

test("Gate B and Publish refuse a function whose list changed after Build, and Build puts the new one in", async () => {
  const { runner } = await functionAtGateB(holding);
  save("b@optedout.example");
  expect(said(() => approveB(fn))).toContain('gw reject acme/fn --gate B --comment "rebuild with updated customers suppression list"');
  save("a@old.example");
  approveB(fn);
  save("b@optedout.example");
  const stopped = await advance(f, fn, { runner });
  expect(stopped).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining('gw reopen acme/fn --gate B --comment "rebuild with updated customers suppression list"') });
  expect(made()).toEqual([]);
});

test("a function built before its lists were recorded: Publish compares its steps, and sends it back once when they differ", async () => {
  const forget = () => signSnapshot(f, fn, (s) => void delete s.suppressionHashes);
  await functionAtGateB(holding);
  forget();
  approveB(fn);
  const runner = building("function", holding);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  await functionAtGateB(holding);
  forget();
  save("b@optedout.example");
  const refusal = said(() => approveB(fn));
  expect(refusal).toContain("and records it from now on");
  expect(refusal).toContain('gw reject acme/fn --gate B --comment "rebuild with updated customers suppression list"');
  decideGate(f, fn, { gate: "B", decision: "rejected", comment: "rebuild with updated customers suppression list" });
  expect((await advance(f, fn, { runner })).stage).toBe("gate_b");
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  expect(made()).toHaveLength(1);
});

test("a function Clay already made is recorded though a list changed, and isn't registered as a routine on the old one", async () => {
  const { runner } = await functionAtGateB(holding, { kind: "routine" });
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  let held: string;
  try {
    held = /approval (aar_[A-Za-z0-9]+) is pending/.exec((await advance(f, fn, { runner })).statusMessage!)![1]!;
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(new ClayTwin(f.root).exec(["approvals", "approve", held], f.root)?.exitCode).toBe(0);
  save("b@optedout.example");
  resetForRetry(f, fn);
  const stopped = await advance(f, fn, { runner });
  expect(stopped).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining("is published and recorded, but not registered as the routine") });
  expect(json(fn, "published.json").functionId).toBe(made()[0]!.id);
  expect(Object.keys(twinState(f).routines)).toEqual([]);
  // The list as it was built with again: the same retry registers it.
  save("a@old.example");
  resetForRetry(f, fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
});

test("a live function play is checked by the lists it holds, though it has no plan.md", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  const id = made()[0]!.id;
  const check = () => {
    const s = new Reads(f, fn, "a test");
    const guard = new ListGuard(f, "acme", readMapSync(s), s.clay.read);
    return guard.check(guard.reach([id]));
  };
  expect(check()).toEqual({ blocked: [], unchecked: [], paused: [] });
  signSnapshot(f, fn, (s) => void delete s.suppressionHashes);
  expect(check()).toEqual({ blocked: [], unchecked: [], paused: [] });
  save("b@optedout.example");
  expect(check().blocked).toEqual([expect.objectContaining({ ref: "acme/fn", why: expect.stringContaining('changed since it went live ("customers")'), next: 'gw idea acme "change acme/fn: use the updated customers suppression list"' })]);
});

/* A list is known current, known old, or not known: said and asked, never silent and never a dead end. */

/** What a person is asked before Gate B is approved, or "" when it is refused or nothing is asked. */
const askedAt = (ref: PlayRef, more: Partial<GateDecision> = {}): PersonNeeded | null => {
  try {
    approveB(ref, more);
    return null;
  } catch (e) {
    if (!(e instanceof PersonNeeded)) throw e;
    return e;
  }
};
/** Clay stops showing the code of every step, in the draft and in every version. */
const hideCode = () => editTwin(f, (s) => {
  for (const w of Object.values(s.workflows)) for (const g of [w, ...Object.values(w.publishedGraphs)]) for (const n of g.nodes) if (n.nodeType === "code") delete n.code;
});
const forgetLists = (of: PlayRef) => signSnapshot(f, of, (s) => void delete s.suppressionHashes);
/** `acme/fn` published by an older gw: its step holds the list, and neither its spec nor its snapshot says so. */
async function olderFunction() {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  forgetLists(fn);
}
const saving = () => {
  const now = listsNow(f, "acme");
  return { now, said: liveListLines("customers", now, 2000, false).join("\n") };
};
const optOut = () => listInbox(f).filter((x) => x.kind === "opt-out");
const quiet = () => quietLines(f, undefined, checkAll(f), 2000).join("\n");

test("an older live function whose step holds an old list is named when the list is saved, in the inbox and by gw check --quiet", async () => {
  await olderFunction();
  save("b@optedout.example");
  // Its steps are read when a list is saved.
  const { now, said } = saving();
  expect(now).toEqual([expect.objectContaining({ ref: "acme/fn", lists: ["customers"], sends: true })]);
  expect(said).toContain('1 live play still holds the old "customers" list');
  expect(said).toContain("acme/fn  may be contacting people on the new list, through what calls it");
  expect(said).not.toContain("sends nothing outside Clay");
  expect(sendingNow("customers", now)).toHaveLength(1);
  // The inbox reads nothing from Clay: not known until gw check looked, then known old.
  expect(optOut()).toEqual([expect.objectContaining({ play: "acme/fn", title: expect.stringContaining("its live steps haven't been read"), next: "gw check acme" })]);
  expect(quiet()).toContain('it still holds the old "customers" list');
  expect(optOut()).toEqual([expect.objectContaining({ play: "acme/fn", title: 'may be contacting people on the new list, through what calls it: it still holds the old "customers" list', next: 'gw idea acme "change acme/fn: use the updated customers suppression list"' })]);
  // The same as saved again: nothing to say.
  save("a@old.example");
  expect(saving().said).toBe("");
  expect(optOut()).toEqual([]);
});

test("a live function whose step Clay doesn't show is said not to be known, never fine", async () => {
  await olderFunction();
  hideCode();
  const { now, said } = saving();
  expect(now).toEqual([expect.objectContaining({ ref: "acme/fn", lists: [], unsure: [expect.stringMatching(/^Clay doesn't show the code of its steps "\[GREENWARE\] suppress: customers", "Normalize domain", "Mark presence" and 3 more, so nobody can tell whether they hold/)] })]);
  expect(said).toContain('acme/fn may hold "customers" too');
  expect(said).toContain('gw idea acme "change acme/fn: rebuild it with the current opt-out lists"');
  expect(sendingNow("customers", now)).toHaveLength(1);
  expect(quiet()).toContain("Clay doesn't show the code of its step");
  expect(optOut()).toEqual([expect.objectContaining({ play: "acme/fn", next: 'gw idea acme "change acme/fn: rebuild it with the current opt-out lists"' })]);
  // Clay can't even be asked: still said.
  writeFileSync(join(f.root, "clients/acme/client.yaml"), "id: [\n");
  expect(listsNow(f, "acme")).toEqual([expect.objectContaining({ ref: "acme/fn", stopped: false, unsure: [expect.stringContaining("its live steps haven't been read")] })]);
});

test("a list saved while Clay holds the function for approval is in the pending message: don't approve it, and what to do instead", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  const again = async () => {
    resetForRetry(f, fn);
    return (await advance(f, fn, { runner })).statusMessage!;
  };
  try {
    expect((await advance(f, fn, { runner })).statusMessage).toContain("is pending. Check that the source is still snapshot");
    save("b@optedout.example");
    const old = await again();
    expect(old).toMatch(/Clay approval aar_\S+ is pending: don't approve it\. suppression list "customers" changed after Build/);
    expect(old).toContain("Deny it in Clay");
    expect(old).toContain('gw idea acme "change acme/fn: rebuild it with the current opt-out lists"');
    save("a@old.example");
    expect(await again()).toContain("is pending. Check that the source is still snapshot");
    // What it calls counts too, and what nobody can check is for the person who decides.
    editTwin(f, (s) => s.workflows[snapshotOf(f, fn)!.workflowId]!.nodes.push({ id: "nd_c", name: "Hand over", nodeType: "subworkflow_call", subworkflowId: "wf_theirs", incomingEdges: [] } as never));
    addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
    expect(await again()).toMatch(/check this too, which Greenware can't: Opt-out lists not checked: "Their enrichment" \(wf_theirs\) wasn't made by a play here/);
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(made().map((w) => w.id)).toEqual(["wf_theirs"]);
});

test("a spec that only mentions suppression names no list: Build passes, and so does Gate B of a function without recorded lists", async () => {
  const prose = "Suppression/DNC checks belong to the workflow that calls this function, as does suppression/partners.";
  const { play } = await functionAtGateB(null, { scope: prose });
  expect(play.stage).toBe("gate_b");
  forgetLists(fn);
  approveB(fn);
  expect(loadApproval(f, fn, "B")).toMatchObject({ decision: "approved" });
  // The line of its own counts.
  for (const [scope, lists] of [["- **Opt-out list:** `suppression/customers`", 1], ["Opt-out list: none; the caller checks suppression/customers", 0]] as const) {
    const { play: p } = await functionAtGateB(null, { scope });
    expect([p.stage, p.attempts.at(-1)!.errors.length]).toEqual(lists ? ["build", 1] : ["gate_b", 0]);
  }
});

const damage = (id: string, name: string) => writeFileSync(file({ client: "acme", id }, name), '{"workflowId":');

test("an unrelated play with a damaged publish record isn't in the way: its signed snapshot says which workflow is its", () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  damage("lookalikes", "published.json");
  const need = askedAt(mine)!;
  expect(need.lines.join(" ")).toContain("wf_theirs");
  expect(need.lines.join(" ")).not.toContain("acme/lookalikes");
  // Without its snapshot nobody can tell: asked in the same question, and gw doctor names it.
  damage("lookalikes", "snapshot.json");
  // Its workflow is live next to this one, under the play's name now.
  const ackLive = [...Object.keys(twinState(f).workflows), "acme/lookalikes"];
  const both = askedAt(mine, { ackLive })!;
  expect(both.questions).toEqual(["Did you check those opt-out lists yourself, and publish this workflow?"]);
  expect(both.lines.join(" ")).toMatch(/wf_theirs.*that may be acme\/lookalikes's workflow, and nobody can tell/);
  expect(approveB(mine, { agreed: both.shown, ackLive }).uncheckedCalls!.map((x) => x.id)).toEqual(["wf_theirs", "acme/lookalikes"]);
  const home = process.env.GW_HOME;
  process.env.GW_HOME = f.root;
  try {
    expect(runDoctor().filter((c) => c.name === "play acme/lookalikes")).toEqual([expect.objectContaining({ ok: false, detail: expect.stringContaining("its publish record can't be read"), fix: "restore plays/acme/lookalikes/published.json from git or a backup, then: gw check acme" })]);
  } finally {
    if (home === undefined) delete process.env.GW_HOME;
    else process.env.GW_HOME = home;
  }
});

test("a called play with a damaged publish record is still checked, by its signed snapshot", () => {
  oldList(second.ref);
  damage("second", "published.json");
  calls(second.workflowId);
  expect(said(() => approveB(mine))).toContain("acme/second: an opt-out list changed since it went live");
});

const heldIn = (graphs: unknown[]) => {
  const { hashes, unknown } = stepLists(f, "acme", graphs);
  return { hashes, unknown };
};
test("the code of a step is read wherever Clay keeps it, from the draft only while that is the version, and is never guessed", () => {
  save("a@old.example");
  const name = "[GREENWARE] suppress: customers";
  const node = (more: object) => ({ id: "nd_1", nodeType: "code", name, ...more });
  expect([stepScript(node({ code: "x" })), stepScript(node({ scriptVersionId: "sv_1", currentScriptVersion: { id: "sv_1", code: "y" } }))]).toEqual(["x", "y"]);
  // Another script than the one this version runs, or one that doesn't say which it is, isn't its script.
  for (const kept of [{ scriptVersionId: "sv_1", currentScriptVersion: { id: "sv_2", code: "y" } }, { currentScriptVersion: { id: "sv_2", code: "y" } }, { scriptVersionId: "sv_1", currentScriptVersion: { code: "y" } }, { currentScriptVersion: "z" }, { scriptVersionId: "sv_1" }]) expect(stepScript(node(kept))).toBeNull();
  const version = { id: "snap_1", nodes: [node({ scriptVersionId: "sv_1" })] };
  const clay = (latest: string) => (args: string[]) => args[1] === "graph" ? { nodes: [node({ code: code() })] } : { data: [{ id: latest }] };
  const current = { customers: suppressionListHash(f, "acme", "customers")! };
  expect(heldIn([withCode(clay("snap_1"), "wf_1", version)])).toEqual({ hashes: current, unknown: [] });
  // A later draft holds other code, or may: the live version's isn't known.
  for (const read of [clay("snap_2"), () => { throw new Error("no"); }]) {
    expect(heldIn([withCode(read, "wf_1", version)])).toEqual({ hashes: {}, unknown: [expect.stringContaining(`Clay doesn't show the code of its step "${name}"`)] });
  }
  // Under another name it is found by its script, and a step only named like one isn't taken for it.
  expect(heldIn([{ nodes: [node({ name: "Drop customers", code: code() })] }])).toEqual({ hashes: current, unknown: [] });
});

test("a function whose code Clay doesn't show goes through on one yes at Gate B, and not without it", async () => {
  const { play, runner } = await functionAtGateB(hidden, { names: true });
  expect(play.stage).toBe("gate_b");
  const why = expect.stringContaining("Clay doesn't show the code of its step");
  expect(json(fn, "snapshot.json").uncheckedLists).toEqual([why]);
  expect(gateBReport(f, loadPlay(f, fn)).problems.join("\n")).toContain("opt-out lists not checked: Clay doesn't show the code");
  const need = askedAt(fn)!;
  expect(need.questions).toHaveLength(1);
  expect(need.lines.join(" ")).not.toContain("doesn't hold");
  expect(approveB(fn, { agreed: need.shown }).uncheckedCalls).toEqual([{ id: "lists:acme/fn", why, version: snapshotOf(f, fn)!.snapshotId, lists: { customers: suppressionListHash(f, "acme", "customers")! } }]);
  expect((await advance(f, fn, { runner })).status).toBe("done");
});

test("a called play whose code Clay doesn't show is asked about, not passed", async () => {
  await olderFunction();
  hideCode();
  const id = made()[0]!.id;
  const s = new Reads(f, fn, "a test");
  const guard = new ListGuard(f, "acme", readMapSync(s), s.clay.read);
  expect(guard.check(guard.reach([id]))).toEqual({ blocked: [], paused: [], unchecked: [{ id, workflowId: id, version: expect.any(String), lists: expect.any(Object), why: expect.stringContaining("acme/fn: Clay doesn't show the code of its step") }] });
});

test("Gate B names a paused play the draft calls, in one question with the rest, and Publish needs that yes", async () => {
  await pausePlay(f, second.ref);
  calls(second.workflowId);
  const only = askedAt(mine)!;
  expect(only.lines).toEqual([expect.stringMatching(/^Paused by a person: acme\/second is paused \(gw pause, .*\) and would run again\.$/)]);
  expect(only.questions).toEqual(["Publish a workflow that calls acme/second though it is paused?"]);
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  asBuilt();
  const need = askedAt(mine)!;
  expect(need.questions).toEqual(["Did you check those opt-out lists yourself, and publish a workflow that calls acme/second though it is paused?"]);
  expect(approveB(mine, { agreed: need.shown }).uncheckedCalls!.map((x) => x.id)).toEqual(["wf_theirs", "paused:acme/second"]);
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
});

test("Gate B says so when a pause of a play the draft calls didn't finish, instead of that it is paused", async () => {
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  expect((await pausePlay(f, second.ref)).proven).toBe(false);
  clearFaults(f.root);
  calls(second.workflowId);
  const half = askedAt(mine)!;
  expect(half.lines).toEqual([expect.stringMatching(/^Paused by a person: a pause or resume of acme\/second didn't finish \(gw pause, .*\), so part of it may be running, and the rest would run again\.$/)]);
  expect(half.questions).toEqual(["Publish a workflow that calls acme/second though a pause or resume didn't finish?"]);
});

test("a play paused after Gate B stops Publish, which says that a yes takes Build and Verify again", async () => {
  calls(second.workflowId);
  approveB(mine);
  await pausePlay(f, second.ref);
  const stopped = await advance(f, mine, { runner: scripted });
  expect([stopped.stage, stopped.status]).toEqual(["publish", "blocked"]);
  expect(stopped.statusMessage).toContain("Paused by a person: acme/second is paused");
  expect(stopped.statusMessage).toContain("This sends it through Build and Verify again, and Gate B then asks you at a terminal: gw reopen acme/mine --gate B");
  expect(published(snapshotOf(f, mine)!.workflowId)).toBeNull();
});

test("a yes at Gate B is to that pause of a play: paused again, or by a record nobody can read, it is asked again", async () => {
  calls(second.workflowId);
  await pausePlay(f, second.ref);
  agreeing((agreed) => approveB(mine, { agreed }));
  const at = pausePath(f, second.ref);
  const first = readFileSync(at, "utf8");
  const going = { workflowId: snapshotOf(f, mine)!.workflowId, version: snapshotOf(f, mine)!.snapshotId, edits: [], unknown: [], back: (c: string) => c };
  const asked = (yes = loadApproval(f, mine, "B")!.uncheckedCalls) => publishProblem(f, mine, going, yes);
  expect(asked()).toBeNull();
  // gw pause again, while it is paused, is the same pause.
  await pausePlay(f, second.ref);
  expect(asked()).toBeNull();
  rmSync(at);
  await Bun.sleep(5);
  await pausePlay(f, second.ref);
  expect(asked()).toContain("Paused by a person: acme/second is paused");
  writeFileSync(at, "{");
  expect(asked()).toContain("acme/second may be paused");
  // A yes to a record nobody can read isn't one to the next such record.
  const yes = agreeing((agreed) => approveGoingLive(f, mine, going, agreed));
  expect(asked(yes)).toBeNull();
  writeFileSync(at, "{{");
  expect(asked(yes)).toContain("acme/second may be paused");
  writeFileSync(at, first);
  expect(asked()).toBeNull();
});

test("when a play on an old list is called through another live play, that one is named too, with its own command", () => {
  oldList(second.ref);
  const between = clonePlay(f, { client: "acme", id: "lookalikes" }, "between");
  editTwin(f, (s) => {
    const w = s.workflows[between.workflowId]!;
    w.publishedGraphs[w.publishedSnapshotId!]!.nodes.push({ id: "nd_q", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: second.workflowId } });
  });
  builtWithIt(between.ref);
  calls(between.workflowId);
  const refusal = said(() => approveB(mine));
  const fix = ['gw idea acme "change acme/second: use the updated customers suppression list"', 'acme/between calls it, so it needs a new version too: gw idea acme "change acme/between: call the updated acme/second"', 'gw reject acme/mine --gate B --to build'];
  const at = fix.map((x) => refusal.indexOf(x));
  expect(at[0]).toBeGreaterThan(0);
  expect(at[1]).toBeGreaterThan(at[0]!);
  expect(at[2]).toBeGreaterThan(at[1]!);
});

/* Every list the steps hold is recorded, for every play type, and only for the version Build recorded. */

/** Build, and then the opt-out step somebody asked for that no plan names, recorded in build.json as a change to the plan. */
const addsStep = (script: () => string | undefined = code, name = "[GREENWARE] suppress: customers", then: Then | null = leavesOut, inputs?: Record<string, unknown>): Runner => ({ name: "scripted", async runStage(ctx) {
  const r = await runsHidden({ code: script }, ctx.stage, () => scripted.runStage(ctx));
  if (ctx.stage !== "build") return r;
  const build = json(mine, "build.json");
  let added: ReturnType<Then> = [];
  editTwin(f, (s) => {
    const w = s.workflows[build.workflowId]!;
    const trigger = w.triggers[0]!.nodeId!;
    added = [finds(trigger), listStep({ code: script, name, inputs }, "nd_who"), ...(then ? then("nd_list", "nd_who") : [])];
    w.nodes = [...w.nodes.filter((n) => !ADDED.test(n.id)), ...added] as typeof w.nodes;
  });
  const planDeltas = [...(build.planDeltas ?? []).filter((d: { node?: string }) => !added.some((n) => n.name === d.node)), ...added.map((n) => ({ kind: "node-added", node: n.name, reason: "Asked for at Gate B" }))];
  writeFileSync(file(mine, "build.json"), JSON.stringify({ ...build, planDeltas, nodes: [...build.nodes.filter((n: { id: string }) => !ADDED.test(n.id)), ...added.map(inBuild)] }));
  return r;
} });
async function askedForList(script?: () => string | undefined) {
  save("a@old.example");
  const runner = addsStep(script);
  decideGate(f, mine, { gate: "B", decision: "rejected", comment: "also leave out everyone on our customers opt-out list" });
  return { runner, play: await advance(f, mine, { runner }) };
}
const guardOf = (ref: PlayRef) => {
  const s = new Reads(f, ref, "a test");
  return new ListGuard(f, "acme", readMapSync(s), s.clay.read);
};
const liveVersions = (id: string) => [...(readMapSync(new Reads(f, mine, "a test")).live.find((w) => w.id === id)?.versions ?? [])].sort();
const starting = (ref: PlayRef, id: string) => {
  const guard = guardOf(ref);
  return guard.check(guard.reach([id]));
};

test("a list step no plan names is recorded at Build, so Gate B, Publish, saving the list, the inbox and a start all check it", async () => {
  const { runner, play } = await askedForList();
  expect(play.stage).toBe("gate_b");
  expect(snapshotOf(f, mine)!.suppressionHashes).toEqual({ customers: suppressionListHash(f, "acme", "customers")! });
  save("b@optedout.example");
  expect(said(() => approveB(mine))).toContain('gw reject acme/mine --gate B --to build --comment "rebuild with updated customers suppression list"');
  save("a@old.example");
  approveB(mine);
  save("b@optedout.example");
  const stopped = await advance(f, mine, { runner });
  expect([stopped.stage, stopped.status]).toEqual(["publish", "blocked"]);
  expect(stopped.statusMessage).toContain("customers");
  save("a@old.example");
  resetForRetry(f, mine);
  expect((await advance(f, mine, { runner })).status).toBe("done");
  save("b@optedout.example");
  expect(saving().now.map((x) => [x.ref, x.lists])).toContainEqual(["acme/mine", ["customers"]]);
  expect(optOut()).toContainEqual(expect.objectContaining({ play: "acme/mine", title: expect.stringContaining('still holds the old "customers" list') }));
  const wf = snapshotOf(f, mine)!.workflowId;
  expect(starting(mine, wf).blocked).toMatchObject([{ ref: "acme/mine" }]);
  // Recorded by an earlier gw, which wrote down only what a plan names: its live steps are read.
  for (const change of [(s: { suppressionHashes?: unknown; suppressionFrom?: unknown }) => void (s.suppressionHashes = {}, delete s.suppressionFrom), (s: { suppressionHashes?: unknown }) => void delete s.suppressionHashes]) {
    signSnapshot(f, mine, change);
    expect(starting(mine, wf).blocked).toMatchObject([{ ref: "acme/mine" }]);
  }
});

test("a draft an earlier gw built has its steps read, whatever that gw wrote down of its plan", async () => {
  await askedForList();
  signSnapshot(f, mine, (s) => void (s.suppressionHashes = {}, delete s.suppressionFrom));
  const lists = () => draftLists(f, mine, "human", snapshotOf(f, mine)!);
  expect(lists()).toEqual({ old: [], unknown: [] });
  save("b@optedout.example");
  expect(lists()).toEqual({ old: [expect.stringContaining("customers")], unknown: [] });
  // Steps nobody could read stop Gate B: that isn't a yes, and isn't an old list.
  injectFault(f.root, { command: "workflows graph get", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 50 });
  expect(lists()).toEqual({ old: [], unknown: [], unread: expect.stringContaining("cannot read which opt-out lists this workflow holds") });
  const again = "cannot read which opt-out lists this workflow holds";
  expect(said(() => draftDrift(f, mine, "human"))).toContain(again);
  await functionAtGateB(holding);
  forgetLists(fn);
  const down = () => injectFault(f.root, { command: "workflows graph get", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 50 });
  down();
  const refusal = said(() => approveB(fn));
  expect(refusal).toStartWith("Gate B: cannot read which opt-out lists this function holds");
  expect(refusal).toEndWith("Nothing is known to have changed. Try again once Clay answers: gw approve acme/fn --gate B");
  expect(refusal).not.toMatch(/no longer matches|gw reject|gw reopen/);
});

test("Build is sent back for a step that holds a list in other words than the generated code", async () => {
  const { play } = await askedForList(() => code().split("\n").slice(1).join("\n"));
  expect(play).toMatchObject({ stage: "build", status: "manual" });
  expect(play.attempts.at(-1)!.errors[0]).toContain("isn't the generated code of a saved list, so nothing keeps it up to date. The list is saved: copy clients/acme/suppression/customers.py into it unchanged");
});

test("a list a person only typed at Gate B, written into a step by hand: Build stops with the way on, and that way works", async () => {
  const name = "[GREENWARE] suppress: resellers";
  const py = join(f.root, "clients/acme/suppression/resellers.py");
  // What Build can do before the list is saved, and after.
  const inner = addsStep(() => (existsSync(py) ? readFileSync(py, "utf8") : 'SUPPRESSED = frozenset(["one.example"])\n'), name);
  decideGate(f, mine, { gate: "B", decision: "rejected", comment: "never contact our three resellers" });
  const stopped = await advance(f, mine, { runner: inner });
  expect(stopped).toMatchObject({ stage: "build", status: "manual" });
  const said = stopped.statusMessage!;
  expect(said).toContain("gw client suppression acme resellers --csv <file>, where the file is a CSV with the heading `domain` (companies) or `email` (people), and one of them on each line below it. Then gw retry acme/mine");
  expect(said).not.toContain("resellers.py");
  expect(said).not.toContain("rename the step");
  const csv = join(f.root, "resellers.csv");
  writeFileSync(csv, "domain\none.example\ntwo.example\nthree.example\n");
  saveSuppressionList(f, "acme", readSuppressionCsv("resellers", csv));
  resetForRetry(f, mine);
  expect((await advance(f, mine, { runner: inner })).stage).toBe("gate_b");
  expect(Object.keys(snapshotOf(f, mine)!.suppressionHashes!)).toEqual(["resellers"]);
});

test("Build's record counts only for the version gw published: another one published in Clay is judged by its own steps", async () => {
  const { runner } = await askedForList();
  approveB(mine);
  expect((await advance(f, mine, { runner })).status).toBe("done");
  const wf = snapshotOf(f, mine)!.workflowId;
  const old = code();
  expect(starting(mine, wf)).toEqual({ blocked: [], unchecked: [], paused: [] });
  save("b@optedout.example");
  const now = code();
  const step = (script: string | undefined) => republishWith(f, wf, (g) => { const n = g.nodes.find((x) => x.id === "nd_list")!; if (script === undefined) delete n.code; else n.code = script; });
  // Updated in Clay: Build's record says old, and the live step holds the new one.
  step(now);
  expect(starting(mine, wf)).toEqual({ blocked: [], unchecked: [], paused: [] });
  expect(saving().now.map((x) => x.ref)).not.toContain("acme/mine");
  // The other way round: the record is current, and the live step isn't.
  save("a@old.example");
  expect(starting(mine, wf).blocked).toMatchObject([{ ref: "acme/mine" }]);
  expect(saving().now.map((x) => x.ref)).toContain("acme/mine");
  expect(quiet()).toContain("acme/mine");
  expect(optOut().map((x) => x.play)).toContain("acme/mine");
  step(old);
  expect(starting(mine, wf).blocked).toEqual([]);
  step(undefined);
  expect(starting(mine, wf).unchecked).toMatchObject([{ id: wf, why: expect.stringContaining("Clay doesn't show the code of its step") }]);
});

/** A version somebody published in Clay, with the list step changed. `both`: a live trigger still runs the version before it too. */
const stepGone = (wf: string, how: "removed" | "renamed" | "emptied" | "emptied and renamed", both: boolean) => {
  const before = published(wf)!;
  republishWith(f, wf, (g) => {
    const step = g.nodes.find((x) => x.id === "nd_list")!;
    if (how === "removed") g.nodes = g.nodes.filter((x) => x !== step);
    if (how.includes("renamed")) step.name = "Tidy up";
    if (how === "renamed") step.code = "def main(inputs):\n    return {}\n";
    if (how.startsWith("emptied")) step.code = "";
  });
  if (both) editTwin(f, (s) => {
    const w = s.workflows[wf]!;
    for (const g of [w, w.publishedGraphs[w.publishedSnapshotId!]!]) (g.triggers[0] as { pinnedSnapshotId?: string }).pinnedSnapshotId = before;
  });
  return { before, now: published(wf)! };
};

test("a list step removed, renamed or emptied in Clay is asked about wherever the play may start, with one live version and with two", async () => {
  const { runner } = await askedForList();
  approveB(mine);
  expect((await advance(f, mine, { runner })).status).toBe("done");
  const wf = snapshotOf(f, mine)!.workflowId;
  const clean = readFileSync(join(f.root, ".greenware/twin/state.json"), "utf8");
  for (const both of [false, true]) for (const how of ["removed", "renamed", "emptied", "emptied and renamed"] as const) {
    writeFileSync(join(f.root, ".greenware/twin/state.json"), clean);
    const { before, now } = stepGone(wf, how, both);
    const which = [both, how, liveVersions(wf)];
    expect(which).toEqual([both, how, both ? [before, now].sort() : [now]]);
    const why = how === "emptied" ? "isn't the generated code" : `acme/mine: the step for "customers" is gone${both ? ` from its live version ${now}` : ""}, so people on it can be contacted`;
    const got = starting(mine, wf);
    expect([how, both, got.blocked, got.unchecked.map((x) => x.id), got.unchecked[0]!.why]).toEqual([how, both, [], [wf], expect.stringContaining(why)]);
    expect(saving().said).toContain("acme/mine");
    checkAll(f);
    expect(optOut().map((x) => x.play)).toContain("acme/mine");
    if (both || how !== "removed") continue;
    await pausePlay(f, mine);
    expect((await previewResume(f, mine)).unchecked).toEqual([expect.stringContaining('the step for "customers" is gone, so people on it can be contacted')]);
  }
});

test("a function whose list step is gone in Clay is asked about, also by a draft that calls it", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  const id = made()[0]!.id;
  republishWith(f, id, (g) => {
    const step = g.nodes.find((x) => String(x.name).includes("suppress"))!;
    step.name = "Tidy up";
    step.code = "";
  });
  expect(starting(fn, id).unchecked).toMatchObject([{ id, why: expect.stringContaining('the step for "customers" is gone, so people on it can be contacted') }]);
  addWorkflow(f, "wf_caller", "Caller", { calls: id });
  expect(draftCalls(f, fn, "a test", "wf_caller").unchecked).toMatchObject([{ id, why: expect.stringContaining('the step for "customers" is gone') }]);
});

test("a workflow Clay doesn't list has no known live version, so Build's record doesn't answer for it", async () => {
  const { runner } = await askedForList();
  approveB(mine);
  await advance(f, mine, { runner });
  const wf = snapshotOf(f, mine)!.workflowId;
  const s = new Reads(f, mine, "a test");
  const map = readMapSync(s);
  const from = (m: typeof map) => {
    const guard = new ListGuard(f, "acme", m, s.clay.read);
    return guard.check(guard.reach([wf]));
  };
  expect(from(map)).toEqual({ blocked: [], unchecked: [], paused: [] });
  const without = { ...map, live: map.live.filter((w) => w.id !== wf), names: new Map([...map.names].filter(([id]) => id !== wf)) };
  expect(from(without).unchecked).toMatchObject([{ id: wf, why: expect.stringContaining("which version of it is live couldn't be read") }]);
});

test("the version that went live is signed at Publish", async () => {
  const wf = snapshotOf(f, mine)!.workflowId;
  approveB(mine);
  await advance(f, mine, { runner: scripted });
  expect(loadPlay(f, mine).wentLive).toEqual({ workflowId: wf, snapshotId: published(wf)!, builtSnapshotId: snapshotOf(f, mine)!.snapshotId });
});

/* What a spec promises. */

test("a line that starts like an opt-out line and names no list in the one form fails Spec with the form; prose decides nothing", () => {
  const spec = (line: string) => `# Spec\n## Goal\nx\n## Scope\nInputs: domain\n${line}\n## Out of scope\nOpt-out lists: the caller's\n`;
  for (const line of ["Opt-out list: customers", "Opt out list: suppression/customers", "Opt-out list (email): suppression/customers", "2. Opt-out list: customers", "| Opt-out list | suppression/customers |", "- **Opt-out lists:** suppression/a, suppression/b", "### Opt-out lists", "Opt-out list: none of the people on suppression/customers", "Suppression list: customers"]) {
    expect([line, optOutLineErrors(spec(line))]).toEqual([line, [expect.stringContaining("exactly `Opt-out list: suppression/<name>`")]]);
  }
  for (const line of ["Opt-out list: suppression/customers", "- **Opt-out list:** `suppression/customers`", "3. Opt-out list: suppression/customers."]) expect(optOutLines(spec(line))).toEqual({ lists: ["customers"], callers: [], unread: [] });
  expect(optOutLines(spec("- **Opt-out list:** `suppression/customers` (the caller decides)."))).toEqual({ lists: ["customers"], callers: ["customers"], unread: [] });
  expect(optOutLines(spec("Opt-out list: suppression/customers\nOpt-out list: suppression/customers (the caller decides)"))).toMatchObject({ callers: [] });
  for (const line of ["Opt-out list: suppression/customers (the caller checks it)", "Opt-out list: suppression/customers, the caller decides"]) expect([line, optOutLineErrors(spec(line))]).toEqual([line, [expect.stringContaining("with ` (the caller decides)` after it")]]);
  for (const line of ["Opt-out list: none", "Opt-out list: none (the caller checks it)", "Opt-out list: none; the caller checks suppression/customers", "It never returns anybody on `suppression/customers`.", "Suppression/DNC checks belong to the workflow that calls this function"]) expect(optOutLines(spec(line))).toEqual({ lists: [], callers: [], unread: [] });
  for (const line of ["Opt-out list: none, except suppression/customers", "Opt-out list: none; except suppression/customers", "Opt-out list: none (only suppression/customers)", "Opt-out list: none, suppression/customers"]) expect([line, optOutLineErrors(spec(line)).length]).toEqual([line, 1]);
  // Named outside Scope, where nothing reads it.
  expect(optOutLineErrors(`${spec("x")}## Assumptions\nOpt-out list: suppression/customers\n`)).toHaveLength(1);
});

test("Spec itself fails on such a line, and both gates always say which lists a function applies", async () => {
  copyOf(fnBase);
  save("a@old.example");
  createPlay(f, "acme", "Normalize incoming domains as a reusable function", { id: "fn" });
  const inner = new ScriptedRunner("function");
  const promising: Runner = { name: "scripted", async runStage(ctx) {
    const r = await inner.runStage(ctx);
    if (ctx.stage === "spec") writeFileSync(file(fn, "spec.md"), text(fn, "spec.md").replace("## Acceptance criteria", "Opt-out list: customers\n## Acceptance criteria"));
    return r;
  } };
  const failed = await advance(f, fn, { runner: promising });
  expect([failed.stage, failed.status]).toEqual(["spec", "manual"]);
  expect(failed.attempts.at(-1)!.errors.join()).toContain("exactly `Opt-out list: suppression/<name>`");

  const line = (gate: "A" | "B") => gateReviewLines(f, loadPlay(f, fn), gate).filter((x) => x.text.startsWith("Opt-out lists this function applies"));
  await functionAtGateB(null, { scope: "It never returns anybody on `suppression/customers`." });
  const none = { text: "Opt-out lists this function applies: none (saved, and not applied here: customers)", tone: "warn" as const };
  expect([line("A"), line("B")]).toEqual([[none], [none]]);
  // At Gate A, gw approve refuses such a line with the command gw show gives.
  createPlay(f, "acme", "Normalize incoming domains as a reusable function", { id: "again" });
  const again = { client: "acme", id: "again" };
  expect((await advance(f, again, { runner: new ScriptedRunner("function") })).stage).toBe("gate_a");
  writeFileSync(file(again, "spec.md"), text(again, "spec.md").replace("## Acceptance criteria", "Opt-out list: customers\n## Acceptance criteria"));
  const next = nextStep(f, loadPlay(f, again)).command!;
  expect(next).toStartWith("gw reject acme/again --gate A --comment ");
  expect(said(() => decideGate(f, again, { gate: "A", decision: "approved" }))).toEndWith(`This sends it back: ${next}`);
  await functionAtGateB(holding, { names: true });
  const applied = { text: `Opt-out lists this function applies: customers${BY}` };
  expect([line("A"), line("B")]).toEqual([[{ text: "Opt-out lists this function applies: customers" }], [applied]]);
});

/* Asked once. */

test("a yes at Gate B is remembered for the version that went live, and asked again when the list or the version changes", async () => {
  const { runner } = await functionAtGateB(hidden);
  agreeing((agreed) => approveB(fn, { agreed }));
  // Saved again after the yes: that is another question, and Publish says what Build is to do.
  save("b@optedout.example");
  const stopped = await advance(f, fn, { runner });
  expect([stopped.stage, stopped.status]).toEqual(["publish", "blocked"]);
  expect(stopped.statusMessage).toContain("Nobody said yes to that at Gate B, as it stands now");
  expect(stopped.statusMessage).toContain('--comment "put the opt-out lists in as they are saved now, and Gate B asks a person about them"');
  save("a@old.example");
  resetForRetry(f, fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  const id = made()[0]!.id;
  hideCode();
  expect(starting(fn, id)).toEqual({ blocked: [], unchecked: [], paused: [], settled: [expect.stringContaining("acme/fn (")] });
  expect(optOut()).toEqual([]);
  save("b@optedout.example");
  expect(starting(fn, id).unchecked).toHaveLength(1);
  save("a@old.example");
  republishWith(f, id, () => {});
  hideCode();
  expect(starting(fn, id).unchecked).toHaveLength(1);
  // A record nobody signed is no yes.
  save("a@old.example");
  const at = join(f.root, ".greenware/list-checks/acme", `${id}.json`);
  writeFileSync(at, readFileSync(at, "utf8").replace(/"version": "[^"]+"/, `"version": "${published(id)}"`));
  expect(starting(fn, id).unchecked).toHaveLength(1);
});

test("the way back tells Build what is so: nothing was updated when a person only has to be asked", async () => {
  calls(second.workflowId);
  approveB(mine);
  await pausePlay(f, second.ref);
  const stopped = await advance(f, mine, { runner: scripted });
  expect(stopped.statusMessage).toContain('--comment "no change needed for acme/second, which is paused: Gate B asks a person about it"');
  expect(stopped.statusMessage).not.toContain("call the updated workflow");
});

test("saving another list never turns down a function whose lists an earlier gw didn't record: its steps are read as a person, and not read is not known", async () => {
  const { runner } = await functionAtGateB(holding);
  signSnapshot(f, fn, (s) => (delete s.suppressionHashes, delete s.suppressionFrom));
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  try {
    await advance(f, fn, { runner });
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  const title = () => (refreshPendingFunctions(f, "acme"), listInbox(f).find((x) => x.play === "acme/fn")!.title);
  const before = title();
  expect(before).toContain("is pending. Check that the source is still snapshot");
  saveSuppressionList(f, "acme", { name: "partners", kind: "domain", values: ["p.example"], skipped: 0, source: "p.csv" });
  expect(title()).toBe(before);
  injectFault(f.root, { command: "workflows graph get", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 2 });
  const unread = title();
  expect(unread).toContain("cannot read which opt-out lists this function holds");
  expect(unread).not.toContain("don't approve it");
  expect(unread).not.toContain("Deny it in Clay");
  expect(title()).toBe(before);
  save("b@optedout.example");
  expect(title()).toContain("don't approve it");
});

test("saving a list rewrites the message of a function Clay holds for approval, in the inbox and gw show, before any retry", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  try {
    await advance(f, fn, { runner });
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  const shown = () => [listInbox(f).find((x) => x.play === "acme/fn")!.title, loadPlay(f, fn).statusMessage!];
  const before = shown();
  expect(refreshPendingFunctions(f, "acme")).toEqual([]);
  save("b@optedout.example");
  expect(refreshPendingFunctions(f, "acme").map((x) => x.id)).toEqual(["fn"]);
  for (const x of shown()) expect(x).toContain("don't approve it");
  save("a@old.example");
  refreshPendingFunctions(f, "acme");
  expect(shown()).toEqual(before);
  // The command a person saves a list with does it, at a real terminal, since only a person may.
  const csv = join(f.root, "new.csv");
  writeFileSync(csv, "email\nb@optedout.example\n");
  let screen = "";
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/main.ts"), "client", "suppression", "acme", "customers", "--csv", csv], {
    env: { ...env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
    terminal: { cols: 200, rows: 40, data: (at: { write(s: string): void }, d: Uint8Array) => {
      const asked = screen.includes("[y/N]");
      screen += Buffer.from(d).toString("utf8");
      if (!asked && screen.includes("[y/N]")) at.write("y\r");
    } },
  } as Parameters<typeof Bun.spawn>[1]);
  await child.exited;
  endShell(child);
  expect(screen).toContain("acme/fn: Publish: Clay approval");
  for (const x of shown()) expect(x).toContain("don't approve it");
});

/* A list step does something only when a later step acts on it. */

const list = { name: "customers", kind: "email" as const, values: ["a@old.example"], skipped: 0, source: "c.csv" };
const passesOn = inCode('def handler(context):\n    return {"domain": context.get_input("domain"), "cleared": context.get_input("clear")}\n');
type Case = Pick<ListStep, "code" | "then" | "inputs">;
const CASES: Record<string, Case> = {
  "at the end": { code: () => suppressionCode(list), then: null },
  "read and not acted on": { code: () => suppressionCode(list), then: passesOn },
  "code of its own": { code: () => 'BLOCKED = ["a@old.example"]\ndef handler(context):\n    return {"suppressed": context.get_input("email") in BLOCKED, "key": ""}\n' },
  "hidden code": { code: () => undefined, then: earlyReturn },
};
/** The same step built into each type of play. */
async function builtInto(kind: "function" | "routine" | "workflow", x: Case, saved: boolean) {
  if (kind !== "workflow") return { ref: fn, ...(await functionAtGateB({ ...x, inGroup: true }, { kind, unsaved: !saved })) };
  copyOf(live);
  if (saved) save("a@old.example");
  const runner = addsStep(x.code, undefined, x.then === undefined ? leavesOut : x.then, x.inputs);
  decideGate(f, mine, { gate: "B", decision: "rejected", comment: "also leave out everyone on our customers opt-out list" });
  return { ref: mine, runner, play: await advance(f, mine, { runner }) };
}
const listLine = (ref: PlayRef) => gateReviewLines(f, loadPlay(f, ref), "B").filter((x) => x.text.startsWith("Opt-out lists this"));

for (const kind of ["function", "routine", "workflow"] as const) for (const saved of [true, false]) {
  test(`a list step in a ${kind}, with ${saved ? "the list" : "no list"} saved: at the end, only read, with code of its own, and with hidden code`, async () => {
    const said = async (name: string) => {
      const { play } = await builtInto(kind, CASES[name]!, saved);
      return { at: `${play.stage} ${play.status}`, errors: play.attempts.at(-1)!.errors.join("\n") };
    };
    const inside = kind === "workflow" ? "" : " of the function (inside the group)";
    const saveIt = "a person saves it first: gw client suppression acme customers --csv <file>";
    const end = await said("at the end");
    expect(end.at).toBe("build manual");
    expect(end.errors).toContain(`no later step${inside} uses whether the step "[GREENWARE] suppress: customers" cleared somebody, so whoever is on the list goes on like everyone else. Act on its \`clear\` output in a later step${inside}: a rules conditional that pins \`$.clear\``);
    const own = await said("code of its own");
    expect(own.at).toBe("build manual");
    expect(own.errors).toContain('the step "[GREENWARE] suppress: customers" is named for an opt-out list, and its code isn\'t the generated code of a saved list');
    expect(own.errors).toContain(saved ? "copy clients/acme/suppression/customers.py into it unchanged" : saveIt);
    if (!saved) expect(end.errors).toContain(saveIt);

    // Read, and nobody is left out: it goes on, and the gate never says "applies".
    const read = await said("read and not acted on");
    if (saved) {
      expect([kind, read.at]).toEqual([kind, "gate_b gate"]);
      expect(listLine(kind === "workflow" ? mine : fn)).toEqual([{ text: `Opt-out lists this ${kind === "workflow" ? "workflow" : "function"} checks: customers${BY}. Greenware can't see that "Leave them out" stops whoever is on it${kind === "workflow" ? ': "Suppression check" can still run for them, and Greenware can\'t see what it does' : ""}. Look at it: gw clay --client acme workflows nodes get ${snapshotOf(f, kind === "workflow" ? mine : fn)!.workflowId} nd_act`, tone: "warn" }]);
    } else expect([read.at, read.errors.includes(saveIt)]).toEqual(["build manual", true]);

    // Its code isn't shown: recorded as not known, asked at Gate B, and said when a list is saved later.
    const { play, ref, runner } = await builtInto(kind, CASES["hidden code"]!, saved);
    expect([kind, play.stage]).toEqual([kind, "gate_b"]);
    expect(snapshotOf(f, ref)!.uncheckedLists).toEqual([expect.stringContaining('Clay doesn\'t show the code of its step "[GREENWARE] suppress: customers"')]);
    const need = askedAt(ref)!;
    expect(need.lines.join(" ")).toContain("Clay doesn't show the code of its step");
    approveB(ref, { agreed: need.shown });
    expect((await advance(f, ref, { runner })).status).toBe("done");
    expect(saving().now.map((x) => x.ref)).not.toContain(`acme/${ref.id}`);
    save("b@optedout.example");
    expect(saving().now.map((x) => x.ref)).toContain(`acme/${ref.id}`);
    expect(optOut().map((x) => x.play)).toContain(`acme/${ref.id}`);
  });
}

test("a hidden step named for a list that nothing reads is refused too; one that acts makes the gate say applies, unless it is beside the steps everyone goes through", async () => {
  for (const kind of ["function", "workflow"] as const) {
    const { play } = await builtInto(kind, { code: () => undefined, then: null }, true);
    expect([kind, play.stage, play.attempts.at(-1)!.errors[0]]).toEqual([kind, "build", expect.stringContaining("uses whether the step")]);
  }
  const { ref } = await builtInto("function", { code }, true);
  expect(listLine(ref)).toEqual([{ text: `Opt-out lists this function applies: customers${BY}` }]);
  expect(snapshotOf(f, ref)!.onlyCheckedLists).toBeUndefined();
  // In the workflow it is a branch of its own, next to the one that contacts people.
  await builtInto("workflow", { code }, true);
  expect(listLine(mine)).toEqual([{ text: `Opt-out lists this workflow checks: customers${BY}. Greenware can't see that "Cleared by the opt-out list?" stops whoever is on it: "Suppression check" can still run for them, and Greenware can't see what it does. Look at it: gw clay --client acme workflows nodes get ${snapshotOf(f, mine)!.workflowId} nd_rule`, tone: "warn" }]);
});

test("a draft an earlier gw built, whose list step leaves nobody out, is sent back at Gate B and at Publish for that, not for a change", async () => {
  for (const [why, change] of [["uses whether the step", (nodes) => void (nodes.find((n) => n.id === "nd_rule")!.inputSchema = {})], ["nothing is pinned to the input `email` of the step", (nodes) => void (nodes.find((n) => n.id === "nd_list")!.inputSchema = {})]] as Array<[string, (nodes: Array<Record<string, unknown>>) => void]>) {
    for (const at of ["Gate B", "Publish"]) {
      const { runner } = await functionAtGateB(holding);
      forgetLists(fn);
      if (at === "Publish") approveB(fn);
      editTwin(f, (s) => change(s.workflows[snapshotOf(f, fn)!.workflowId]!.nodes as unknown as Array<Record<string, unknown>>));
      const x = at === "Publish" ? (await advance(f, fn, { runner })).statusMessage! : said(() => approveB(fn));
      expect(x).toContain("an earlier gw built this draft, and this one needs its opt-out list step to leave people out: ");
      expect(x).toContain(why);
      expect(x).toContain(`Send it back: gw ${at === "Publish" ? "reopen" : "reject"} acme/fn --gate B --comment "make the opt-out list step leave people out". Build and Verify then run again, which may use credits`);
      expect(x).not.toMatch(/no longer matches|changed after Gate B/);
    }
    expect(made()).toEqual([]);
  }
});

test("Build refuses a list step that is given nobody to look up, in every play type, and says what to pin", async () => {
  const pins = '"email": {"type": "string", "sourceNodeId": "<the step or trigger that has it>", "sourcePath": "$.email"}';
  for (const kind of ["function", "routine", "workflow"] as const) for (const inputs of [{}, { domain: domainOf("x") }, { email: { type: "string" } }]) {
    const { play } = await builtInto(kind, { code, inputs }, true);
    expect([kind, play.stage, play.status]).toEqual([kind, "build", "manual"]);
    expect(play.attempts.at(-1)!.errors[0]).toContain('nothing is pinned to the input `email` of the step "[GREENWARE] suppress: customers", so it clears nobody.');
    expect(play.attempts.at(-1)!.errors[0]).toContain(pins);
  }
  // By what its code looks people up by: a list of companies by either, and with hidden code one of the two.
  const domains = () => suppressionCode({ ...list, kind: "domain", values: ["old.example"] });
  const step = (more: object) => ({ nodes: [{ id: "nd_1", nodeType: "code", name: "[GREENWARE] suppress: customers", ...more }] });
  const from = (name: string) => ({ inputSchema: { [name]: { sourceNodeId: "nd_0", sourcePath: "$.x" } }, incomingEdges: [{ sourceNode: "nd_0" }] });
  const refused = (more: object) => idleLists(step(more)).join().match(/input `[^ ]+(?: or `\w+`)?/)?.[0];
  expect([refused({ code: domains(), ...from("email") }), refused({ code: domains(), ...from("domain") }), refused({ code: domains(), ...from("website") }), refused({}), refused(from("domain")), refused(from("email"))]).toEqual([undefined, undefined, "input `domain` or `email`", "input `email` or `domain`", undefined, undefined]);
});

test("a list step pinned to a step that doesn't run before it is refused, and one pinned to a step nobody can see never says applies", async () => {
  const late = await builtInto("function", { code, inputs: { email: { type: "string", sourceNodeId: "nd_rule", sourcePath: "$.email" } } }, true);
  expect(late.play.attempts.at(-1)!.errors[0]).toContain("is pinned to a step that doesn't run before it, so it clears nobody. Pin it in its inputSchema to the trigger, or to an earlier step");
  const g = (...pinned: string[]) => ({ nodes: [
    ...["early", "beside"].map((id) => ({ id, nodeType: "code", code: "", incomingEdges: [{ sourceNode: "start" }] })),
    { id: "list", nodeType: "code", inputSchema: { properties: Object.fromEntries(pinned.map((x, i) => [["email", "domain"][i], { sourceNodeId: x, sourcePath: "$.email" }])) }, incomingEdges: [{ sourceNode: "early" }] },
  ] });
  expect(["early", "start", "beside", "list", "gone"].map((x) => listInput(g(x), "list", ["email"]))).toEqual([null, null, "late", "late", "unknown"]);
  expect([listInput(g("early", "gone"), "list", ["email", "domain"]), listInput(g("early", "gone"), "list", ["email"])]).toEqual(["unknown", null]);
  await builtInto("function", { code, inputs: { email: { type: "string", sourceNodeId: "nd_elsewhere", sourcePath: "$.email" } } }, true);
  expect(listLine(fn).map((x) => x.text)).toEqual([expect.stringContaining(`checks: customers. Greenware can't see where the step "[GREENWARE] suppress: customers" gets its email. Look at it: gw clay`)]);
});

test("a function that only answers whether somebody is on the list says so at both gates, when its spec leaves it to the caller", async () => {
  const scope = "Opt-out list: suppression/customers (the caller decides)";
  const line = (gate: "A" | "B") => gateReviewLines(f, loadPlay(f, fn), gate).filter((x) => x.text.startsWith("Opt-out lists this function"));
  const says = (why: string, by = BY) => [{ text: `Opt-out lists this function checks: customers${by}. ${why}`, tone: "warn" as const }];
  // Its last step is the list step, so whoever calls it gets the answer.
  const { play } = await functionAtGateB({ ...holding, then: null }, { scope });
  expect([play.stage, line("A"), line("B")]).toEqual(["gate_b", says("The caller must stop everyone it isn't `clear` for: the function itself won't stop anyone", ""), says("The caller must stop everyone it isn't `clear` for")]);
  // What a code step makes of the answer isn't read, so nothing says that the caller gets it.
  await functionAtGateB({ ...holding, then: passesOn }, { scope });
  const look = (id: string) => `. Look at it: gw clay --client acme workflows nodes get ${snapshotOf(f, fn)!.workflowId} ${id}`;
  expect(line("B")).toEqual(says(`The caller must stop everyone it isn't \`clear\` for, and Greenware can't see that the function gives them the answer${look("nd_act")}`));
  // One that stops them all the same applies it, and one without those words still has to.
  await functionAtGateB(holding, { scope });
  expect(line("B")).toEqual([{ text: `Opt-out lists this function applies: customers${BY}` }]);
  expect((await functionAtGateB({ ...holding, then: null }, { names: true })).play.stage).toBe("build");
  // The answer has to reach the caller.
  const kept = await functionAtGateB({ ...holding, then: inCode('def handler(context):\n    return {"domain": context.get_input("domain")}\n') }, { scope });
  expect(kept.play.attempts.at(-1)!.errors[0]).toContain(`spec.md says the caller decides about the opt-out list "customers", and the function doesn't give the answer back: pass \`clear\`, \`suppressed\` and \`reason\` of the step`);
});

/** A graph around one list step, `list`: each step by its id, what it holds and what runs before it (`from`, or `from:route`). */
const graphOf = (steps: Record<string, Record<string, unknown> & { after?: string[] }>) => ({
  nodes: Object.entries<Record<string, unknown> & { after?: string[] }>({ ...steps, list: { after: ["start"], inputSchema: { properties: { email: { type: "string", sourceNodeId: "start", sourcePath: "$.email" } } }, ...steps.list } }).map(([id, { after = [], ...n }]) => ({
    id, name: id, nodeType: "code", ...n,
    incomingEdges: after.map((x) => { const [sourceNode, route] = x.split(":"); return { sourceNode, ...(route === "else" ? { isDefaultRoute: true } : route ? { ruleId: route } : {}) }; }),
  })),
});
const pin = (from = "list", sourcePath = "$.clear", name = "listed") => ({ inputSchema: { type: "object", properties: { [name]: { type: "boolean", sourceNodeId: from, sourcePath } } } });
type Item = [string[], string, unknown?];
const rules = (...each: Array<{ id: string; items: Item[]; mode?: "And" | "Or" }>) => ({ nodeType: "conditional", conditionalMode: "rules", rulesConditionalConfig: { rules: each.map(({ id, items, mode = "And" }) => ({ id, condition: { type: "GroupOp", combinationMode: mode, items: items.map(([dataPath, operator, value]) => ({ type: "BinOp", dataPath, operator, value })) } })) } });
const rule = (...items: Item[]) => rules({ id: "r", items });
/** A reference to one field of one step, as an action's input holds it. */
const goes = (from: string, sourcePath = "$.email") => ({ type: "reference", expression: "{{who}}", sourceBindings: { who: { sourceNodeId: from, sourcePath } } });
const sends = (inputMappingConfig: Record<string, unknown>, actionKey = "send-email") => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_x", actionKey, inputMappingConfig }] });
/** It mails the address the list step looks up. */
const send = sends({ to: goes("start") });
const py = (...body: string[]) => `def handler(context):\n${body.map((l) => `    ${l}`).join("\n")}\n`;
/** The word Gate B uses for a graph around one list step, or "refused" when Build doesn't take it. */
const wordFor = (steps: Parameters<typeof graphOf>[0], members?: string[]) => {
  const { used } = listUse(graphOf(steps), "list", members);
  return paths(steps, { members }).applies ? "applies" : used ? "checks" : "refused";
};
const paths = (steps: Parameters<typeof graphOf>[0], opts: Parameters<typeof listPaths>[2] = {}, ...ids: string[]) => listPaths(graphOf(steps), (ids.length ? ids : ["list"]).map((id) => ({ id, fields: ["email"] })), opts);
const says = (rows: Record<string, ["applies" | "checks" | "refused", Parameters<typeof graphOf>[0], string[]?]>) => {
  for (const [name, [word, steps, members]] of Object.entries(rows)) expect([name, wordFor(steps, members)]).toEqual([name, word]);
};
const cond = { ...rule([["listed"], "True"]), ...pin(), after: ["list"] };
const emailFrom = (from: string) => ({ inputSchema: { properties: { email: { type: "string", sourceNodeId: from, sourcePath: "$.email" } } } });
const action = (actionPackageId: string, actionKey: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId, actionKey }] });
const slack = action("ad402586-6ea0-418c-8f42-3eae964728e9", "slack-send-message-to-dm");
const audiences = { nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1", actionKey: "upsert-audiences-record", inputMappingConfig: { entityType: { type: "static", value: "CONTACT" }, "lookupFields|selectedLookupFields": { type: "static", value: ["email"] }, "lookupFields|email": goes("start"), "recordFields|job_title": goes("start", "$.title") } }] };
const calls1 = { nodeType: "subworkflow_call", subworkflowId: "wf_resolve_company" };
const flow = { cond, send: { ...send, after: ["cond:r"] }, skip: { after: ["cond:else"] } };

test("what code does with the answer is never more than checks, also when it returns early", () => {
  const s = 's = context.get_input("listed")';
  const person = { domain: { type: "string", sourceNodeId: "start", sourcePath: "$.domain" }, country: { type: "string", sourceNodeId: "start", sourcePath: "$.country" } };
  const last = (...body: string[]) => ({ last: { inputSchema: { properties: { ...pin().inputSchema.properties, ...person } }, code: py('domain = context.get_input("domain")', 'country = context.get_input("country")', ...body), after: ["list"] } });
  const bodies: Record<string, string[]> = {
    "returns them with a status": [s, 'if s: return {"domain": domain, "status": "suppressed"}', 'return {"domain": domain}'],
    "blank for one country": [s, 'if s and country == "US": return {"domain": None}', 'return {"domain": domain}'],
    "the wrong way round": [s, 'if not s: return {"domain": None}', 'return {"domain": domain}'],
    "returns early": [s, "if s:", '    return {"domain": None}', 'return {"domain": domain}'],
    "blanks the value": [s, 'return {"domain": None if s else domain}'],
    "only says so": [s, 'return {"domain": domain, "status": "skip" if s else "ok"}'],
    "only passes it on": ['return {"on_list": context.get_input("listed")}'],
  };
  for (const [name, body] of Object.entries(bodies)) says({ [name]: ["checks", last(...body)], [`${name}, in a function`]: ["checks", last(...body), ["list", "last"]] });
  // The check blanks the domain, and the next step takes it from the trigger.
  says({ "past the check": ["checks", { ...last(s, 'return {"domain": None if s else domain}'), send: { ...send, inputSchema: { properties: person }, after: ["last"] } }] });
  // Two lists in one condition count for neither.
  const both = { b: { after: ["list"] }, last: { inputSchema: { properties: { a: pin().inputSchema.properties.listed, b: { sourceNodeId: "b", sourcePath: "$.clear" } } }, code: py('a = context.get_input("a")', 'b = context.get_input("b")', "if a and b: return {}", 'return {"x": 1}'), after: ["b"] } };
  says({ "one list and the other": ["checks", both] });
  expect(paths(both, {}, "b").applies).toBe(false);
  // A route picked in code, and a model that picks one.
  says({
    "a route picked in code": ["checks", { ...flow, cond: { nodeType: "conditional", conditionalMode: "code", code: py(s, 'if s: context.transition_to("skip", "r")', 'else: context.transition_to("send", "e")'), ...pin(), after: ["list"] } }],
    "a model decides": ["checks", { ...flow, cond: { nodeType: "conditional", conditionalMode: "agentic", agentConditionalConfig: { prompt: "Go on when {{listed}}", routes: [{ id: "r" }] }, ...pin(), after: ["list"] } }],
    "a model decides, with rules left from before": ["checks", { ...flow, cond: { ...cond, conditionalMode: "agentic" } }],
    // A rule on what code made of the answer: nobody can tell what that is.
    "a rule on what code made of it": ["checks", { mid: { ...pin(), code: py(s, 'return {"allowed": not s}'), after: ["list"] }, cond: { ...rule([["ok"], "True"]), ...pin("mid", "$.allowed", "ok"), after: ["mid"] }, send: { ...send, after: ["cond:else"] } }],
    "only in a comment": ["refused", { last: { ...pin(), code: py("return {}  # listed", '"""listed"""'), after: ["list"] } }],
  });
});

test("applies is for a rule whose onward route only `clear` being True opens, and whose other route reaches nothing outside Clay", () => {
  says({
    "a rule past the send": ["applies", flow],
    "a rule that ends the run": ["applies", { cond, send: flow.send }],
    "the whole output, read by its field": ["applies", { ...flow, cond: { ...rule([["all", "clear"], "True"]), ...pin("list", "$", "all"), after: ["list"] } }],
    // Without an answer the default route is taken: that one has to stop.
    "whoever it says no of is stopped": ["checks", { cond: { ...rule([["listed"], "False"]), ...pin(), after: ["list"] }, send: { ...send, after: ["cond:else"] }, skip: { after: ["cond:r"] } }],
    "it asks for the text true": ["checks", { ...flow, cond: { ...rule([["listed"], "Equal", "true"]), ...pin(), after: ["list"] } }],
    "it asks for the value true": ["checks", { ...flow, cond: { ...rule([["listed"], "Equal", true]), ...pin(), after: ["list"] } }],
    "it reads who is on the list, which nobody is without an address": ["refused", { cond: { ...rule([["listed"], "True"]), ...pin("list", "$.suppressed"), after: ["list"] }, send: { ...send, after: ["cond:else"] }, skip: { after: ["cond:r"] } }],
    "nothing reads it": ["refused", { send: { ...send, after: ["list"] } }],
    "only the key is read": ["refused", { ...flow, cond: { ...cond, ...pin("list", "$.key") } }],
    "pinned, and no rule names it": ["refused", { ...flow, cond: { ...rule([["fit"], "True"]), ...pin(), after: ["list"] } }],
    // The two routes meet again.
    "both routes lead to the send": ["checks", { ...flow, send: { ...send, after: ["cond:r", "cond:else"] }, skip: {} }],
    "the routes meet before the send": ["checks", { cond, extra: { after: ["cond:r"] }, send: { ...send, after: ["extra", "cond:else"] } }],
    "the routes meet after a note": ["checks", { cond, note: { after: ["cond:else"] }, extra: { after: ["cond:r"] }, join: { nodeType: "merge", after: ["note", "extra"] }, send: { ...send, after: ["join"] } }],
    "the routes meet, with nothing outside Clay after": ["applies", { cond, enrich: { ...send, after: ["cond:r"] }, last: { after: ["enrich", "cond:else"] } }],
    "both routes lead to the same step": ["checks", { cond, last: { after: ["cond:r", "cond:else"] } }],
    "the wrong way round": ["checks", { ...flow, send: { ...send, after: ["cond:else"] }, skip: { after: ["cond:r"] } }],
    "never true": ["checks", { ...flow, cond: { ...rule([["listed"], "NotEmpty"]), ...pin(), after: ["list"] } }],
    "a field inside the answer": ["checks", { ...flow, cond: { ...cond, ...pin("list", "$.clear.value") } }],
    "the whole output, taken for the answer": ["checks", { ...flow, cond: { ...cond, ...pin("list", "$") } }],
    "an item of the output": ["refused", { ...flow, cond: { ...cond, ...pin("list", "$[0]") } }],
    "an edge that names no rule": ["checks", { ...flow, tag: { after: ["cond:r"] }, send: { ...send, after: ["cond:other"] } }],
    "an edge without a rule": ["checks", { ...flow, tag: { after: ["cond:r"] }, send: { ...send, after: ["cond"] } }],
    "a rule before it sends": ["checks", { ...flow, cond: { ...rules({ id: "fit", items: [[["fit"], "True"]] }, { id: "r", items: [[["listed"], "True"]] }), ...pin(), after: ["list"] }, send: { ...send, after: ["cond:fit", "cond:r"] } }],
    "a rule before it that sends nothing": ["applies", { ...flow, tag: { after: ["cond:fit"] }, cond: { ...rules({ id: "fit", items: [[["fit"], "True"]] }, { id: "r", items: [[["listed"], "True"]] }), ...pin(), after: ["list"] } }],
    "or when something else is so": ["checks", { ...flow, cond: { ...rules({ id: "r", mode: "Or", items: [[["listed"], "True"], [["fit"], "True"]] }), ...pin(), after: ["list"] } }],
    "only when something else is so too": ["applies", { ...flow, cond: { ...rule([["listed"], "True"], [["fit"], "True"]), ...pin(), after: ["list"] } }],
    "only when something else is so too, and nothing to send": ["applies", { cond: { ...rule([["listed"], "True"], [["fit"], "True"]), ...pin(), after: ["list"] }, tag: { after: ["cond:r"] } }],
    "a send next to the check": ["checks", { ...flow, other: { ...send, after: ["start"] } }],
    "a second trigger that goes straight to the send": ["checks", { ...flow, send: { ...send, after: ["cond:r", "other"] } }],
    "a second trigger that is a step, too": ["checks", { ...flow, other: { nodeType: "trigger" }, send: { ...send, after: ["cond:r", "other"] } }],
    "a second trigger that goes to the check, without what it looks up": ["checks", { ...flow, list: { after: ["start", "other"] } }],
    "two triggers, and one step that takes the email of either": ["applies", { ...flow, either: { after: ["start", "other"] }, list: { ...emailFrom("either"), after: ["either"] }, send: { ...sends({ to: goes("either") }), after: ["cond:r"] } }],
    "a send after the check, next to the rule": ["checks", { ...flow, other: { ...send, after: ["list"] } }],
    "a send before the rule": ["checks", { send: { ...send, after: ["list"] }, cond: { ...cond, after: ["send"] }, more: { after: ["cond:r"] } }],
    "a send before the check": ["checks", { send: { ...send, after: ["start"] }, list: { after: ["send"] }, cond, more: { after: ["cond:r"] } }],
    "a tool that gets it as a value": ["checks", { send: { ...send, ...pin(), after: ["list"] } }],
    "a tool that names it without a pin": ["checks", { send: { ...send, note: "On the list: {{clear}}", after: ["list"] } }],
  });
  // Every path to the rule runs the list step, and every path to the list step the one it is pinned to.
  says({
    "a branch around the list step into the rule": ["checks", { ...flow, cond: { ...cond, after: ["list", "start"] } }],
    "a branch around the list step, by another rule": ["checks", { ...flow, fit: { ...rule([["fit"], "True"]), after: ["start"] }, list: { after: ["fit:r"] }, cond: { ...cond, after: ["list", "fit:else"] } }],
    "pinned to a step that runs on one branch only": ["checks", { ...flow, fit: { ...rule([["fit"], "True"]), after: ["start"] }, clean: { after: ["fit:r"] }, list: { ...emailFrom("clean"), after: ["clean", "fit:else"] } }],
    "pinned to a step that runs on every branch": ["applies", { ...flow, clean: { after: ["start"] }, fit: { ...rule([["fit"], "True"]), after: ["clean"] }, extra: { after: ["fit:r"] }, list: { ...emailFrom("clean"), after: ["extra", "fit:else"] }, send: { ...sends({ to: goes("clean") }), after: ["cond:r"] } }],
    // A result is what `gw export` reads, and Audiences is what other plays run on.
    "both routes lead to the workflow's result": ["checks", { ...flow, last: { name: "[GREENWARE] result", after: ["send", "cond:else"] } }],
    "their own result": ["applies", { ...flow, last: { name: "[GREENWARE] result", after: ["send"] }, skip: { name: "[GREENWARE] stopped by the opt-out list", after: ["cond:else"] } }],
    "both routes lead to Write to Audiences": ["checks", { ...flow, write: { ...audiences, after: ["send", "cond:else"] } }],
    "Write to Audiences for the others only": ["applies", { ...flow, write: { ...audiences, after: ["send"] } }],
    "a loop": ["checks", { ...flow, skip: { after: ["cond:else", "again"] }, again: { after: ["skip"] } }],
    "a list step that runs per item": ["checks", { ...flow, list: { after: ["start"], listMode: true } }],
    // Who it tells: their own team is no contact, and it is named; a sequence is.
    "a note to their own team": ["applies", { ...flow, skip: { ...slack, after: ["cond:else"] } }],
    "a note to their own team about everybody": ["checks", { ...flow, skip: { ...slack, after: ["cond:else", "cond:r"] } }],
    "a sequence for people on the list": ["checks", { ...flow, skip: { ...action("a2584689-b965-4a25-847d-17b7abcddca3", "hubspot-enroll-contact"), after: ["cond:else"] } }],
    "a function call for people on the list": ["checks", { ...flow, skip: { ...calls1, after: ["cond:else"] } }],
    "a function call before the list step": ["checks", { ...flow, look: { ...calls1, after: ["start"] }, list: { after: ["look"] } }],
    "an agent before the list step": ["checks", { ...flow, look: { nodeType: "agent", agentPrompt: "Book the meeting", after: ["start"] }, list: { after: ["look"] } }],
    // A CRM record can be a campaign's member, or start a sequence.
    "a Salesforce record for people on the list": ["checks", { ...flow, skip: { ...action("d0c0a70d-7c1e-40de-b214-9d8d82672770", "create-object"), after: ["cond:else"] } }],
    "a HubSpot record for people on the list": ["checks", { ...flow, skip: { ...action("a2584689-b965-4a25-847d-17b7abcddca3", "hubspot-create-object"), after: ["cond:else"] } }],
    "a Pipedrive person for people on the list": ["checks", { ...flow, skip: { ...action("3e6c66d3-39f4-452a-bd6a-9614a1b38155", "pipedrive-oauth-create-person"), after: ["cond:else"] } }],
    "a web call before the list step": ["checks", { ...flow, look: { ...action("pkg_clay", "http-api"), after: ["start"] }, list: { after: ["look"] } }],
  });
  expect(paths({ ...flow, skip: { ...slack, after: ["cond:else"] } })).toEqual({ applies: true, step: "cond", reaches: ["skip"], aside: ["skip"], checked: ["$.email of the trigger"] });
  expect(paths({ ...flow, cond: { ...cond, after: ["list", "start"] } }).doubt).toBe('it can run without "list" before it');
  expect(paths({ ...flow, list: { after: ["start", "other"] } }).doubt).toBe('"list" can run without the trigger before it, and then looks up nobody');
  // Several lists in one rule: only when every one of them has to clear somebody.
  const two = (mode: "And" | "Or") => graphOf({ b: { after: ["list"], inputSchema: { properties: { email: { sourceNodeId: "start", sourcePath: "$.email" } } } }, cond: { ...rules({ id: "r", mode, items: [[["a"], "True"], [["b"], "True"]] }), inputSchema: { properties: { a: { sourceNodeId: "list", sourcePath: "$.clear" }, b: { sourceNodeId: "b", sourcePath: "$.clear" } } }, after: ["b"] }, send: { ...send, after: ["cond:r"] } });
  expect((["And", "Or"] as const).map((mode) => ["list", "b"].map((id) => listPaths(two(mode), [{ id, fields: ["email"] }]).applies))).toEqual([[true, true], [false, false]]);
  // The step to look at, and what they can still get to.
  expect(listUse(graphOf(flow), "list")).toEqual({ used: true, handed: false, by: "cond" });
  expect(paths({ ...flow, other: { ...send, after: ["start"] } })).toMatchObject({ applies: false, step: "cond", doubt: '"other" can still run for them' });
});

test("applies needs each message to go to the very address the list looked up, and says which that is", () => {
  const to = (inputMappingConfig: Record<string, unknown>, more: Record<string, unknown> = {}, actionKey?: string) => ({ ...flow, send: { ...sends(inputMappingConfig, actionKey), ...more, after: ["cond:r"] } });
  const fixed = (value: unknown) => ({ type: "static", value });
  const named = (expression: string) => ({ type: "reference", expression });
  const copy = (...entries: string[]) => `def handler(context):\n    return {${entries.join(", ")}}\n`;
  const via = (code: string, more: Record<string, unknown> = {}) => ({ ...to({ to: goes("mid") }, { after: ["mid"] }), mid: { ...emailFrom("start"), code, ...more, after: ["cond:r"] } });
  const hop = (more: Record<string, unknown>, field = "$.email") => ({ ...to({ to: goes("mid", field) }, { after: ["mid"] }), mid: { ...more, after: ["cond:r"] } });
  says({
    "the same field, pinned as an input of the step": ["applies", to({ to: named("{{email}}") }, emailFrom("start"))],
    "the same field, spelled another way": ["applies", to({ to: goes("start", '$["email"]') })],
    "part of an input that is all of the trigger": ["applies", to({ to: named("{{lead.email}}") }, pin("start", "$", "lead"))],
    "the key of the list step": ["applies", to({ to: goes("list", "$.key") })],
    "with what it says and who it is from": ["applies", to({ to_email: goes("start"), subject: named("Hi {{first_name}}"), body: goes("start", "$.other_email"), from_email: fixed("ann@acme.example"), reply_to: goes("start", "$.owner_email"), campaignId: fixed("c_1"), skipIfEmailExists: fixed(true) })],
    "a lead with its company's site": ["applies", to({ email: goes("start"), website: goes("start", "$.domain") }, {}, "add-lead-to-campaign")],
    "a copy that a step hands on": ["applies", via(copy('"email": context.get_input("email")', '"n": context.get_input("email")'))],
    "a merge of that field alone": ["applies", hop({ nodeType: "merge", mergeInputMappingConfig: { email: { type: "coalesce", candidates: [goes("start")] } } })],
    "a message that is only written": ["applies", { ...flow, write: { nodeType: "tool", message: { subject: "Hi", body: "{{first_name}}" }, after: ["cond:r"] }, send: { ...send, after: ["write"] } }],
    "a task to mail them": ["applies", { ...flow, send: { nodeType: "tool", repTask: { taskType: "email" }, inputSchema: { properties: { recipient_email: { type: "string", sourceNodeId: "start", sourcePath: "$.email" }, body_text: { type: "string", sourceNodeId: "start", sourcePath: "$.intro" } } }, after: ["cond:r"] } }],
    "with a template, the account it is sent from and a name": ["applies", to({ to: goes("start"), email_template_id: fixed("t_1"), email_account_id: fixed("a_1"), to_name: goes("start", "$.first_name") })],
    // Another address.
    "another address in the place for a name": ["checks", to({ to: goes("start"), to_name: goes("start", "$.work_email") })],
    "an account that may be whom it goes to": ["checks", to({ to: goes("start"), to_email_account: fixed("a_1") })],
    "a template that may say whom it goes to": ["checks", to({ to: goes("start"), recipients_template: fixed("t_1") })],
    "an input that may be an address": ["checks", to({ to: goes("start"), email_type: fixed("intro") })],
    "another field of the trigger": ["checks", to({ to: goes("start", "$.work_email") })],
    "a field a later step found": ["checks", hop({ code: 'def handler(context):\n    return {"email": find(context)}\n' })],
    "one more in copy": ["checks", to({ to: goes("start"), cc: goes("start", "$.boss_email") })],
    "a fixed address": ["checks", to({ to: fixed("ann@old.example") })],
    "one of two": ["checks", to({ to: { type: "coalesce", candidates: [goes("start"), goes("start", "$.work_email")] } })],
    "a list of them": ["checks", to({ to: { type: "map", entries: { a: goes("start") } } })],
    "all of the trigger": ["checks", to({ to: goes("start", "$") })],
    "every address in a list": ["checks", to({ to: goes("start", "$.people[*].email") })],
    "run once for each item": ["checks", to({ to: { type: "item", path: "$.email" } }, { listMode: true })],
    "inside other text": ["checks", to({ to: named("{{email}}, bob@new.example") }, emailFrom("start"))],
    "a name nothing is pinned to": ["checks", to({ to: named("{{email}}") })],
    "another address under a name that says nothing": ["checks", to({ to: goes("start"), extra: goes("start", "$.work_email") })],
    "another address inside a value with no telling name": ["checks", to({ to: goes("start"), payload: { type: "map", entries: { extra: goes("start", "$.work_email") } } })],
    "another address in a text with no telling name": ["checks", to({ to: goes("start"), extra: named("also {{work}}") }, pin("start", "$.work_email", "work"))],
    "a fixed address under a name that says nothing": ["checks", to({ to: goes("start"), extra: fixed("ann@old.example") })],
    "the same address again, inside a value": ["applies", to({ to: goes("start"), fields: { type: "map", entries: { mail: goes("start"), first: goes("start", "$.first_name") } } })],
    "in copy, from a field whose name says nothing": ["checks", to({ to: goes("start"), cc: goes("start", "$.boss") })],
    "all that the checked field holds, when it is a list": ["checks", to({ to: goes("start", "$.email[*]") })],
    "the checked field, in a step that runs for each item": ["checks", to({ to: goes("start") }, { listMode: true })],
    "a web call with the address as an input": ["checks", to({ url: fixed("https://api.example/send"), email: goes("start") }, {}, "http-api-v2")],
    "no address at all": ["checks", to({ subject: fixed("Hi") })],
    "no inputs that can be seen": ["checks", { ...flow, send: { nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_x", actionKey: "send-email" }], after: ["cond:r"] } }],
    "a web call, which holds it in its address": ["checks", to({ url: fixed("https://api.example"), "body|email": goes("start") }, {}, "http-api-v2")],
    // Not an address.
    "a contact of the CRM": ["checks", to({ contact_id: goes("start", "$.contact_id") }, {}, "hubspot-enroll-contact")],
    "a contact of the CRM, with the address": ["checks", to({ contactId: goes("start", "$.contact_id"), email: goes("start") })],
    "somebody's profile": ["checks", to({ linkedin_url: goes("start", "$.linkedin") })],
    "a call task": ["checks", { ...flow, send: { nodeType: "tool", repTask: { taskType: "call" }, inputSchema: { properties: { phone_number: { type: "string", sourceNodeId: "start", sourcePath: "$.phone" } } }, after: ["cond:r"] } }],
    "a company, when the list has emails": ["checks", to({ domain: goes("start", "$.domain") })],
    // Changed on the way.
    "a copy that is worked on": ["checks", via(copy('"email": context.get_input("email").lower()'))],
    "a copy given twice": ["checks", via(copy('"email": context.get_input("email")', '"email": context.get_input("n")'))],
    "a copy of an input that isn't pinned": ["checks", via(copy('"email": context.get_input("work_email")'))],
    "a merge of two": ["checks", hop({ nodeType: "merge", mergeInputMappingConfig: { email: { type: "coalesce", candidates: [goes("start"), goes("start", "$.work_email")] } } })],
    // Steps nobody can see into, and other plays' records.
    "an agent after the check": ["checks", { ...flow, look: { nodeType: "agent", agentPrompt: "Find the work email and write to it", after: ["cond:r"] } }],
    "a function nobody can read after the check": ["checks", { ...flow, look: { ...calls1, after: ["cond:r"] } }],
    "another address written to Audiences": ["checks", { ...flow, write: { ...audiences, tools: [{ ...audiences.tools[0], inputMappingConfig: { "lookupFields|email": goes("start", "$.work_email") } }], after: ["cond:r"] } }],
  });
  const other = (steps: Parameters<typeof graphOf>[0]) => { const p = paths(steps); return [p.other?.step, p.other?.why, p.checked.join()]; };
  expect(other(to({ to: goes("start", "$.work_email") }))).toEqual(["send", '"send" goes to $.work_email of the trigger, and the list checked $.email of the trigger', "$.email of the trigger"]);
  expect(other(via(copy('"email": find(context)')))[1]).toBe('"send" goes to $.email of "mid", and the list checked $.email of the trigger');
  expect(other(to({ contact_id: goes("start", "$.id") }))[1]).toBe('the input `contact_id` of "send" can name a record, a profile or a phone number, and the list checked $.email of the trigger');
  expect(other(to({ to: fixed("ann@old.example") }))[1]).toBe('"send" goes to a fixed `to`, and the list checked $.email of the trigger');
  expect(other(to({ to: named("{{email}}") }))[1]).toBe('Greenware can\'t find where "send" takes its `to` from, and the list checked $.email of the trigger');
  // Of an input that need not be a recipient, only that nobody can tell; a recipient is named first.
  const unsure = (key: string) => `Greenware can't tell whether "send" contacts what is in its input \`${key}\`, and the list checked $.email of the trigger`;
  expect(other(to({ to: goes("start"), email_type: fixed("intro") }))[1]).toBe(unsure("email_type"));
  expect(other(to({ to: goes("start"), extra: goes("start", "$.work_email") }))[1]).toBe(unsure("extra"));
  expect(other(to({ email_type: fixed("intro"), to: goes("start", "$.work_email") }))[1]).toContain('"send" goes to $.work_email of the trigger');
  expect(other(to({}))[1]).toBe('Greenware can\'t find in the inputs of "send" whom it goes to, and the list checked $.email of the trigger');
  // Each address it sends to is looked up, one after the other.
  const work = { list: { ...held }, other_list: { ...held, inputSchema: { properties: { email: { type: "string", sourceNodeId: "start", sourcePath: "$.work_email" } } }, after: ["cond:r"] } };
  const both = { cond, cond2: { ...cond, ...pin("other_list"), after: ["other_list"] }, other_list: work.other_list, send: { ...send, after: ["cond2:r"] }, more: { ...sends({ to: goes("start", "$.work_email") }), after: ["send"] } };
  expect(verdict(both).applied.customers).toMatchObject({ checked: ["$.email of the trigger", "$.work_email of the trigger"] });
  // Two lists: what one of them looked up says nothing of the other.
  const partners = { ...both, other_list: { ...both.other_list, name: "[GREENWARE] suppress: partners", code: suppressionCode({ ...list, name: "partners" }) } };
  expect(verdict(partners)).toMatchObject({ applied: {}, onlyChecked: { customers: { node: "more" }, partners: { node: "send" } } });
  // Read as a domain list looks things up.
  const site = { nodeType: "code", name: "[GREENWARE] suppress: customers", code: suppressionCode({ ...list, kind: "domain", values: ["old.example"] }), inputSchema: { properties: { domain: { type: "string", sourceNodeId: "start", sourcePath: "$.domain" } } }, after: ["start"] };
  expect(listVerdicts(graphOf({ ...to({ domain: goes("start", "$.domain") }), list: site })).applied.customers).toMatchObject({ checked: ["$.domain of the trigger"] });
  // A `domain_name` is a company's site as well: the one that was checked, or another.
  const ofSite = (inputs: Record<string, unknown>) => listVerdicts(graphOf({ ...to(inputs), list: site }));
  expect(ofSite({ domain_name: goes("start", "$.domain") }).applied.customers).toMatchObject({ checked: ["$.domain of the trigger"] });
  expect(ofSite({ website: goes("start", "$.domain"), domain_name: goes("start", "$.domain") }).onlyChecked).toEqual({});
  expect(ofSite({ website: goes("start", "$.domain"), domain_name: goes("start", "$.parent") }).onlyChecked.customers!.why).toContain("what is in its input `domain_name`, and the list checked $.domain of the trigger");
  expect(ofSite({ website: goes("start", "$.domain"), companyDomainName: goes("start", "$.parent") }).applied).toEqual({});
  expect(ofSite({ website: goes("start", "$.domain"), company_name: goes("start", "$.company") }).onlyChecked).toEqual({});
  expect(listVerdicts(graphOf({ ...to({ to: goes("start") }), list: site })).onlyChecked.customers!.why).toBe("Greenware can't see that the list looked up everyone it contacts: \"send\" goes to $.email of the trigger, and the list checked $.domain of the trigger");
});

test("in a function, no result with the person in it may be reached either", () => {
  const person = { inputSchema: { properties: { email: { type: "string", sourceNodeId: "start", sourcePath: "$.email" } } } };
  const gives = { ...person, after: ["cond:r"] };
  const says1 = { after: ["cond:else"], code: py('return {"status": "stopped"}') };
  const all = ["list", "cond", "gives", "says"];
  says({
    "the run ends for them": ["applies", { cond, gives }, all],
    "looked up by the trigger's email, past a step outside": ["applies", { list: { after: ["clean"] }, clean: { after: ["start"] }, cond, gives }, all],
    "they get a status and nothing else": ["applies", { cond, gives, says: says1 }, all],
    "a result with the answer in it": ["applies", { cond, gives, says: { ...says1, ...pin() } }, all],
    "a result with their email": ["checks", { cond, gives, says: { ...says1, ...person } }, all],
    "a result with the key, which is their email": ["checks", { cond, gives, says: { ...says1, ...pin("list", "$.key") } }, all],
    "a result with all of the list step": ["checks", { cond, gives, says: { ...says1, ...pin("list", "$") } }, all],
    "a result that names them without a pin": ["checks", { cond, gives, says: { nodeType: "merge", mergeInputMappingConfig: { email: { expression: "{{email}}" } }, after: ["cond:else"] } }, all],
    // The last step returns the email after both routes.
    "the last step, after both routes": ["checks", { cond, extra: { after: ["cond:r"] }, gives: { ...person, after: ["extra", "cond:else"] } }, [...all, "extra"]],
    "another way in": ["checks", { cond, gives: { ...person, after: ["cond:r", "elsewhere"] } }, all],
    "another way out": ["checks", { cond, gives, also: { ...person, after: ["list"] } }, [...all, "also"]],
    "a step left outside follows their route, and is not in the function": ["applies", { cond, gives, parent: { after: ["cond:else"] } }, all],
    "a step left outside reads the check": ["checks", { cond, gives, parent: { ...pin("list", "$.key"), after: ["gives"] } }, all],
    "a step left outside reads the result": ["applies", { cond, gives, parent: { ...pin("gives", "$.email"), after: ["gives"] } }, all],
    "the rule left outside": ["refused", { cond, gives }, ["list"]],
  });
  expect(listUse(graphOf({ cond, gives }), "list", ["list"])).toMatchObject({ used: false, handed: true });
  // Bound to the trigger, or to a step the function leaves behind, an output gives the person back whatever the list says.
  const bound = (sourceNodeId: string) => { const v = verdict({ clean: { after: ["start"] }, list: { after: ["clean"] }, cond, gives, says: says1 }, all, { outputs: { email: { sourceNodeId, path: "$.email" } } }); return v.onlyChecked.customers?.why ?? Object.keys(v.applied); };
  expect([bound("gives"), bound("start"), bound("clean")]).toEqual([["customers"], expect.stringContaining('the function\'s output "email" is bound to the trigger, so its caller gets it for them too'), expect.stringContaining('the function\'s output "email" is bound to "clean", so its caller gets it for them too')]);
});

test("the shape each Build prompt gives earns applies, in a function and in a workflow", () => {
  const shape = (stage: string) => JSON.parse(/```json\n( *\{"nodeType": "conditional"[^`]*)```/.exec(readFileSync(join(import.meta.dir, `../prompts/stages/${stage}.md`), "utf8"))![1]!.replaceAll("<the list step>", "list")) as Record<string, unknown>;
  const { incomingEdges: _a, name: _b, ...inFunction } = shape("function-build");
  const leaves = JSON.parse(/```json\n( *\{"nodeType": "code", "name": "Stopped by[^`]*)```/.exec(readFileSync(join(import.meta.dir, "../prompts/stages/function-build.md"), "utf8"))![1]!.replaceAll("<the list step>", "list")) as Record<string, unknown>;
  const { incomingEdges: _c, name: _d, ...onList } = shape("build");
  says({
    function: ["applies", { cond: { ...inFunction, after: ["list"] }, gives: { inputSchema: { email: { sourceNodeId: "start", sourcePath: "$.email" } }, after: ["cond:clear"] }, leaves: { ...leaves, after: ["cond:else"] } }, ["list", "cond", "gives", "leaves"]],
    workflow: ["applies", { cond: { ...onList, after: ["list"] }, send: { ...send, after: ["cond:clear"] }, result: { name: "[GREENWARE] result", after: ["send"] }, leaves: { ...leaves, name: "[GREENWARE] stopped by the opt-out list", after: ["cond:else"] } }],
  });
});

const held = { nodeType: "code", name: "[GREENWARE] suppress: customers", code: suppressionCode(list) };
const verdict = (steps: Parameters<typeof graphOf>[0], members?: string[], opts: { edits?: GoLiveEdit[]; callers?: string[]; outputs?: Record<string, unknown> } = {}) =>
  listVerdicts({ ...graphOf({ ...steps, list: { ...held, ...steps.list } }), outputRefs: opts.outputs }, opts.edits, members, opts.callers);
const onListEdit = (name: string, path: string, from: unknown, to: unknown): GoLiveEdit => ({ line: 2, target: { kind: "node", name }, path: path.split("."), from, to });

test("the caller is only told to stop people when nothing in the function can reach them first, and it hears the answer", () => {
  const why = (steps: Parameters<typeof graphOf>[0], outputs?: Record<string, unknown>) => verdict(steps, ["list", ...Object.keys(steps)], { callers: ["customers"], outputs }).onlyChecked.customers;
  const caller = { why: "The caller must stop everyone it isn't `clear` for", caller: true };
  const gives = { ...emailFrom("start"), after: ["list"] };
  expect(why({})).toMatchObject(caller);
  expect(why({ gives }, { on_list: { sourceNodeId: "list", path: "$.clear" } })).toMatchObject(caller);
  const no = (x: ReturnType<typeof why>, text: string) => expect([x?.caller, x?.why]).toEqual([undefined, expect.stringContaining(text)]);
  // Somebody it couldn't check isn't on the list either, so that alone is no answer.
  no(why({ gives }, { on_list: { sourceNodeId: "list", path: "$.suppressed" } }), "Greenware can't see that the function gives them the answer");
  no(why({ look: { ...calls1, after: ["start"] }, list: { after: ["look"] } }), '"look" runs before it, and Greenware can\'t see what it does');
  no(why({ gives }), "Greenware can't see that the function gives them the answer");
  no(why({ gives }, { on_list: { sourceNodeId: "gives", path: "$.on_list" } }), "Greenware can't see that the function gives them the answer");
  no(why({ gives }, { who: { sourceNodeId: "list", path: "$.key" } }), "Greenware can't see that the function gives them the answer");
  // It has the answer, and people on the list are contacted all the same.
  no(why({ send: { ...send, after: ["list"] } }, { on_list: { sourceNodeId: "list", path: "$.clear" } }), 'stops whoever is on it: "send" can still run for them');
  no(why({ send: { ...send, after: ["start"] } }, { on_list: { sourceNodeId: "list", path: "$.clear" } }), '"send" can still run for them');
  no(why({ write: { ...audiences, after: ["list"] } }, { on_list: { sourceNodeId: "list", path: "$.clear" } }), '"write" can still run for them');
  // On one way in it looks up nobody, so its answer is no answer.
  no(why({ list: { after: ["start", "other"] } }), '"[GREENWARE] suppress: customers" can run without the trigger before it');
});

test("the word at Gate B is for the draft as the go-live edits leave it, and no edit may touch the list step or the rule", () => {
  const rulePath = "rulesConditionalConfig.rules.0.condition.items.0.operator";
  expect(verdict(flow).applied).toEqual({ customers: { from: "[GREENWARE] suppress: customers", by: ["email"], checked: ["$.email of the trigger"], aside: ["skip"] } });
  const turned = onListEdit("cond", rulePath, "True", "False");
  expect(verdict(flow, undefined, { edits: [turned] })).toMatchObject({ applied: {}, onlyChecked: { customers: { node: "cond" } } });
  // An edit elsewhere that makes a step reach somebody.
  const noted = { ...flow, skip: { ...slack, after: ["cond:else"] } };
  expect(verdict(noted).applied.customers).toMatchObject({ reaches: ["skip"] });
  expect(verdict(noted, undefined, { edits: [onListEdit("skip", "tools.0.actionKey", "slack-send-message-to-dm", "send-email")] }).onlyChecked.customers!.why).toContain('"skip" can still run for them');
  const refused = (e: GoLiveEdit) => listEdits(mine, graphOf({ ...flow, list: held }), [e]).join();
  expect(refused(turned)).toBe('golive.md line 2 changes "cond", a step that acts on an opt-out list, so what goes live could leave out other people than what was tested. Take that edit out of golive.md: gw reopen acme/mine --gate A --comment "take the edit to the opt-out list step out of golive.md"');
  expect(refused(onListEdit(held.name, "inputSchema.properties.email.sourcePath", "$.email", "$.other"))).toContain("a step that holds an opt-out list");
  expect([refused(onListEdit("send", "description", null, "x")), refused(onListEdit("skip", "code", "", "x"))]).toEqual(["", ""]);
});

test("Plan and Build each refuse a go-live edit to an opt-out list step or its rule", async () => {
  const golive = (line: string) => writeFileSync(file(mine, "golive.md"), `# Go-live\n${line}\n`);
  const turned = '- node "Cleared by the opt-out list?" rulesConditionalConfig.rules.0.condition.items.0.operator: "True" → "False"';
  // Plan knows the list step by its name.
  golive('- node "[GREENWARE] suppress: customers" inputSchema.email.sourcePath: "$.email" → "$.other"');
  expect(validateStage("plan", playDir(f, mine), f.config, "acme/mine").join("\n")).toContain('golive.md line 2 changes "[GREENWARE] suppress: customers", the step that holds an opt-out list');
  rmSync(file(mine, "golive.md"));
  // Build knows the rule by what it reads: Gate A approved the edit with the rest of the plan.
  const inner = addsStep();
  const runner: Runner = { name: "scripted", async runStage(ctx) {
    const r = await inner.runStage(ctx);
    if (ctx.stage === "plan") writeFileSync(file(mine, "golive.md"), `${text(mine, "golive.md")}${turned}\n`);
    return r;
  } };
  decideGate(f, mine, { gate: "B", decision: "rejected", to: "plan", comment: "also leave out everyone on our customers opt-out list" });
  expect((await advance(f, mine, { runner })).stage).toBe("gate_a");
  // Saved after Plan, so the plan has no step for it. Build adds one all the same.
  save("a@old.example");
  approveShown(f, mine, { waiveGold: "The twin has no holdout data", withoutLists: ["customers"] });
  expect((await advance(f, mine, { runner })).attempts.at(-1)!.errors.join()).toMatch(/golive\.md line \d+ changes "Cleared by the opt-out list\?", a step that acts on an opt-out list/);
});

test("Gate B and Publish read the rule again on the draft as it goes live", async () => {
  await askedForList();
  writeFileSync(file(mine, "golive.md"), '- node "Cleared by the opt-out list?" rulesConditionalConfig.rules.0.condition.items.0.operator: "True" → "False"\n');
  for (const stage of ["human", "publish"] as const) expect(draftDrift(f, mine, stage).join()).toContain('what would go live no longer leaves out the people it did when it was built: golive.md line 1 changes "Cleared by the opt-out list?"');
  await functionAtGateB(holding);
  approveB(fn);
  editTwin(f, (s) => {
    const n = s.workflows[snapshotOf(f, fn)!.workflowId]!.nodes.find((x) => x.id === "nd_rule") as unknown as { rulesConditionalConfig: { rules: Array<{ condition: { items: Array<{ operator: string }> } }> } };
    n.rulesConditionalConfig.rules[0]!.condition.items[0]!.operator = "False";
  });
  expect(draftDrift(f, fn, "human").join()).toContain('the opt-out list "customers" was applied. Greenware can\'t see that "Cleared by the opt-out list?" stops whoever is on it: its onward route isn\'t one that only `clear` being True opens. Build checks it again: gw reject acme/fn --gate B --comment "check the opt-out lists again"');
  const { statusMessage } = await advance(f, fn, { runner: building("function", holding) });
  expect(statusMessage).toContain("what would go live no longer leaves out the people it did when it was built");
  expect(made()).toEqual([]);
  // The next step is the command in that message, and it gets the play back to Gate B.
  const next = nextStep(f, loadPlay(f, fn));
  expect([next.action, next.command, next.needsHuman]).toEqual(["reopen", 'gw reopen acme/fn --gate B --comment "check the opt-out lists again"', true]);
  expect(statusMessage).toContain(next.command!);
  reopenGate(f, fn, { gate: "B", comment: "check the opt-out lists again" });
  expect((await advance(f, fn, { runner: building("function", holding) })).stage).toBe("gate_b");
});

test("Gate B names whom people it stops still reach, what the test rows showed, and the step no test ran", async () => {
  await functionAtGateB(holding);
  const lines = () => gateReviewLines(f, loadPlay(f, fn), "B").map((x) => x.text).filter((x) => /opt-out list/i.test(x) && !x.startsWith("The steps that were built"));
  expect(snapshotOf(f, fn)!.listTests).toEqual({ lists: { customers: { cleared: 3, listed: 0, unread: 0, unchecked: {} } }, untested: ["nd_out"] });
  expect(lines()).toEqual([`Opt-out lists this function applies: customers${BY}`, "Opt-out list customers in 3 test rows: 3 cleared, 0 on the list, 0 it couldn't check", 'No test ran "Stopped by the opt-out list": only people an opt-out list stops get to it']);
  signSnapshot(f, fn, (s) => void Object.assign(s.appliedLists!.customers!, { reaches: ["Tell sales"] }));
  expect(lines()[0]).toBe(`Opt-out lists this function applies: customers${BY}; people it stops still reach: "Tell sales"`);
  // A step that others can get to still has to be run, however rarely they do.
  const { play } = await functionAtGateB({ ...holding, then: (from, back) => [...leavesOut(from, back),
    { id: "nd_fit", name: "One domain only", nodeType: "conditional", conditionalMode: "rules", inputSchema: { domain: domainOf("nd_act") }, incomingEdges: [{ sourceNode: "nd_act" }],
      rulesConditionalConfig: { rules: [{ id: "one", name: "One", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["domain"], operator: "Equal", value: "never.example" }] } }], endRunOnNoMatch: true } },
    { id: "nd_odd", name: "Hardly ever", nodeType: "code", code: "def handler(context):\n    return {}\n", outputSchema: {}, inputSchema: {}, incomingEdges: [{ sourceNode: "nd_fit", ruleId: "one" }] },
  ] });
  expect([play.stage, play.attempts.at(-1)!.errors.join()]).toEqual(["verify", expect.stringContaining("for every function group member")]);
});

test("a function Greenware can't see all of still gets to Gate B, which says checks: Verify never waits for a step only stopped people get to", async () => {
  /** Puts a step between "Find the email" and the list step. */
  const before = (step: Record<string, unknown>): Then => (from, back) => {
    const added = [{ id: "nd_fit", name: "Look them up", incomingEdges: [{ sourceNode: back }], ...step }, ...leavesOut(from, back)];
    return added as unknown as ReturnType<Then>;
  };
  const late = { incomingEdges: [{ sourceNode: "nd_fit" }] };
  const at = async (then: Then, more: Partial<ListStep> = {}) => {
    const { play } = await functionAtGateB({ ...holding, ...more, then });
    return { stage: play.stage, errors: play.attempts.at(-1)!.errors, line: listLine(fn)[0]?.text, untested: snapshotOf(f, fn)?.listTests?.untested };
  };
  const agent = { nodeType: "agent", agentPrompt: "Look the company up", outputSchema: { note: { type: "string", description: "note" } } };
  const table = { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: { type: "reference", expression: "{{domain}}" } } }] };
  const call = { nodeType: "subworkflow_call", subworkflowId: "wf_called" };
  const sending = () => addWorkflow(f, "wf_called", "Their steps", { fn: true, nodes: [sendStep("nd_send", "Send the intro", {})] });
  for (const [step, prepare, why] of [[agent, undefined, "Greenware can't see what it does"], [table, undefined, "Greenware can't see what it does"], [call, sending, 'its step "Send the intro" reaches outside Clay']] as const) {
    const x = await at(before(step), { after: late, ...(prepare ? { prepare } : {}) });
    expect([x.stage, x.errors, x.untested]).toEqual(["gate_b", [], ["nd_out"]]);
    expect(x.line).toContain(`checks: customers${BY}. Greenware can't see that`);
    expect(x.line).toContain(why);
  }
  const bound = await at(binds(["domain", "nd_act", "$.domain"], ["email", "nd_who", "$.email"]));
  expect([bound.stage, bound.errors, bound.untested]).toEqual(["gate_b", [], ["nd_out"]]);
  expect(bound.line).toContain('checks: customers');
});

test("Verify still asks for a run of every step that a rule doesn't surely keep for stopped people, and names it", async () => {
  const missing = async (then: Then) => {
    const { play } = await functionAtGateB({ ...holding, then });
    return [play.stage, play.status, play.attempts.at(-1)!.errors.join()];
  };
  const rule = (change: (n: Record<string, any>) => void): Then => (from, back) => leavesOut(from, back).map((n) => {
    const copy = structuredClone(n) as Record<string, any>;
    if (n.id === "nd_rule") change(copy);
    return copy as typeof n;
  });
  const item = (n: Record<string, any>) => n.rulesConditionalConfig.rules[0].condition.items[0];
  const not = (name: string) => ["verify", "manual", expect.stringContaining(`for every function group member on the reviewed snapshot. No test ran "${name}"`)];
  // It also depends on something else, so others may be sent that way too.
  expect(await missing(rule((n) => { n.inputSchema.domain = domainOf("nd_who"); n.rulesConditionalConfig.rules[0].condition.items.push({ type: "BinOp", dataPath: ["domain"], operator: "NotEmpty" }); }))).toEqual(not("Stopped by the opt-out list"));
  // In a form that isn't known to stop a missing answer.
  expect(await missing(rule((n) => { Object.assign(item(n), { operator: "NotEmpty" }); }))).toEqual(not("Stopped by the opt-out list"));
  // One that stops who isn't cleared, and lets a missing answer go on with the others.
  expect(await missing((from, back) => rule((n) => { item(n).operator = "False"; })(from, back).map((n) => (n.id === "nd_act" ? { ...n, incomingEdges: [{ sourceNode: "nd_rule", isDefaultRoute: true }] } : n.id === "nd_out" ? { ...n, incomingEdges: [{ sourceNode: "nd_rule", ruleId: "clear" }] } : n)))).toEqual(not("Stopped by the opt-out list"));
  // The wrong way round: only stopped people are given back.
  expect(await missing((from, back) => leavesOut(from, back).map((n) => (n.id === "nd_act" ? { ...n, incomingEdges: [{ sourceNode: "nd_rule", isDefaultRoute: true }] } : n.id === "nd_out" ? { ...n, incomingEdges: [{ sourceNode: "nd_rule", ruleId: "clear" }] } : n)))).toEqual(not("Give it back"));
  // A step that contacts them.
  const mails = sendStep("nd_odd", "Mail them", { campaign_id: "c1", email: "a@new.example" });
  expect(await missing((from, back) => [...leavesOut(from, back), { ...mails, incomingEdges: [{ sourceNode: "nd_rule", isDefaultRoute: true }] } as never])).toEqual(not("Mail them"));
}, 180_000); // six plays, each built and tested

/* Verify stopped on a step no test ran: a person keeps the step or has it changed, and each way gets to Gate B. */

describe("after Verify stopped on a step no test ran", () => {
  /** Also mails the people the list stops. Only somebody on the list gets to that step, and no test row is. */
  const mails = sendStep("nd_odd", "Mail them", { campaign_id: "c1", email: "a@new.example" });
  const mailing: ListStep = { ...holding, email: '"a@old.example" if domain == "old.example" else "reader@" + domain', then: (from, back) => [...leavesOut(from, back), { ...mails, incomingEdges: [{ sourceNode: "nd_rule", isDefaultRoute: true }] } as never] };
  /** Gives the people the list stops back instead. A test may run that, and only a row with somebody on the list gets there. */
  const returning: ListStep = { ...mailing, then: (from, back) => [...leavesOut(from, back), { id: "nd_odd", name: "Give them back", nodeType: "code", code: 'def handler(context):\n    return {"domain": context.get_input("domain")}\n', outputSchema: { domain: { type: "string", description: "domain" } }, inputSchema: { domain: domainOf(back) }, incomingEdges: [{ sourceNode: "nd_rule", isDefaultRoute: true }] }] };
  const at = () => {
    const p = loadPlay(f, fn);
    return [p.stage, p.status];
  };
  const stuck = async (step = mailing) => {
    const got = await functionAtGateB(step);
    expect(at()).toEqual(["verify", "manual"]);
    return got;
  };
  /** A row of the source, with somebody who is on the list. */
  const addRow = (origin?: string) => editTwin(f, (s) => {
    const triggers = s.workflows[snapshotOf(f, fn)!.workflowId]!.triggers as unknown as Array<{ testRows: Array<{ id: string; label: string; inputs: Record<string, unknown> }> }>;
    const rows = triggers.find((x) => x.testRows.length)!.testRows;
    rows.unshift({ ...structuredClone(rows[0]!), ...(origin ? { origin } : {}), id: "wfts_listed", label: "old.example", inputs: { ...rows[0]!.inputs, domain: "old.example" } });
  });
  const cli = (args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_SCENARIO: "function", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1", COLUMNS: "400" } });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  };
  /** Each way on as `gw show` prints it: the case, and its command. */
  const ways = () => Object.fromEntries([...cli(["show", "acme/fn"]).out.matchAll(/^(?:next|or), (.+):\n  → (gw .+)$/gm)].map((m) => [m[1]!, m[2]!]));
  /** Runs one as it is printed, with words in the place for them. */
  const words = "People the opt-out list stops go to no other step";
  const run = (command: string) => cli([...command.replace(/<[^>]+>/, words).matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!).slice(1));
  const KEEP = "to keep the step, once a new row from a real source gets to it";
  const CHANGE = "to change or remove the step";
  const reopened = (replanned = () => {}) => {
    const step = nextStep(f, loadPlay(f, fn));
    expect(run([step, ...step.alternatives!].find((x) => x.action === "reopen")!.command!)).toMatchObject({ code: 0 });
    expect(at()).toEqual(["gate_a", "gate"]);
    replanned();
    decideShown(f, fn, { gate: "A", decision: "approved" }); // the review is read again after what changed
  };
  /** Build looks at the draft and leaves it as it is; `says` goes into its build.json. */
  const idle = (says: Record<string, unknown> = {}, told: string[] = []): Runner => {
    const inner = building("function", mailing);
    return { name: "scripted", async runStage(ctx) {
      if (ctx.stage !== "build") return inner.runStage(ctx);
      told.push(ctx.prompt);
      writeFileSync(file(fn, "build.json"), JSON.stringify({ ...json(fn, "build.json"), ...says }));
      writeFileSync(file(fn, "build.md"), `${text(fn, "build.md")}\nThe step stays; nothing to change.\n`);
      return { ok: true };
    } };
  };
  const lastErrors = () => loadPlay(f, fn).attempts.at(-1)!.errors.join();
  const keepsStep = () => /Mail them|Give them back/.test(JSON.stringify(json(fn, "build.json").nodes));

  test("gw names both cases with their commands, and no view shows one of them as the only step", async () => {
    await stuck(returning);
    expect(ways()).toEqual({ [KEEP]: "gw retry acme/fn", [CHANGE]: 'gw reopen acme/fn --gate A --comment "<your words: what the step should do>"' });
    const { out } = cli(["show", "acme/fn"]);
    expect(out).toContain('no test ran "Give them back", and another Verify of the same draft stops there again unless a new test row gets to the step');
    expect(out).toContain("You decide which");
    expect(out).not.toContain("--from build");
    const step = nextStep(f, loadPlay(f, fn));
    expect([step.command, step.needsHuman, step.when, step.alternatives![0]!.command]).toEqual(["gw retry acme/fn", true, KEEP, 'gw reopen acme/fn --gate A --comment "<their words: what the step should do>"']);
    for (const view of ["board", "show"] as const) expect(humanNext(loadPlay(f, fn), step, view)!.command).toBe("gw show acme/fn");
    expect(playItems(f, loadPlay(f, fn)).map((x) => x.next)).toEqual(["gw show acme/fn"]);
  });

  test("a step that sends outside Clay can't be kept by adding a row: no test may run it, so gw only offers to change it", async () => {
    await stuck();
    // Verify's test with a row that gets to the step is refused, and so is one of the step alone: it stays untested.
    const wf = snapshotOf(f, fn)!.workflowId;
    const inner = building("function", mailing);
    const refused: string[] = [];
    resetForRetry(f, fn);
    await advance(f, fn, { runner: { name: "scripted", async runStage(ctx) {
      addRow();
      for (const test of [["test-data", "run", wf, "--rows", "wfts_listed"], ["nodes", "test", wf, "nd_odd", "--inputs", "{}"]]) {
        const r = clayx(["workflows", ...test], { factory: f, client: loadClient(f, "acme"), mode: "twin", stage: "verify", play: fn });
        refused.push(JSON.parse(r.stdout || r.stderr).error.code);
      }
      // The scripted Verify runs every row with the step swapped for one that does nothing (withoutSending), so not this one.
      editTwin(f, (s) => { for (const x of s.workflows[wf]!.triggers as unknown as Array<{ testRows: Array<{ id: string }> }>) x.testRows = x.testRows.filter((r) => r.id !== "wfts_listed"); });
      const { ok } = await inner.runStage(ctx);
      return { ok };
    } } });
    expect([...new Set(refused)]).toEqual(["test_writes_outside"]);
    const step = nextStep(f, loadPlay(f, fn));
    expect([step.command, step.needsHuman, step.when, step.alternatives!.map((x) => x.action)]).toEqual(['gw reopen acme/fn --gate A --comment "<their words: what should become of the step>"', true, undefined, ["logs", "stop"]]);
    const { out } = cli(["show", "acme/fn"]);
    expect(out).toContain('"Mail them" sends or writes outside Clay, and Greenware lets no test run such a step');
    expect(out).toContain('gw reopen acme/fn --gate A --comment "<your words: what should become of the step>"');
    expect(out).not.toContain("gw retry acme/fn");
  });

  test("to keep the step: a plain retry stops there again without a new row, and gets to Gate B with one", async () => {
    await stuck(returning);
    const keep = ways()[KEEP]!;
    run(keep);
    expect([at(), lastErrors()]).toEqual([["verify", "manual"], expect.stringContaining('No test ran "Give them back"')]);
    addRow();
    expect(run(keep)).toMatchObject({ code: 0 });
    expect([at(), keepsStep()]).toEqual([["gate_b", "gate"], true]);
  });

  test("to change the step: the words get to Build, and the draft it builds by them gets to Gate B", async () => {
    await stuck();
    reopened();
    const told: string[] = [];
    const inner = building("function", holding);
    await advance(f, fn, { runner: { name: "scripted", async runStage(ctx) {
      if (ctx.stage === "build") told.push(ctx.prompt);
      return inner.runStage(ctx);
    } } });
    expect([at(), keepsStep()]).toEqual([["gate_b", "gate"], false]);
    expect(told[0]).toContain(words);
  });

  test("a Build that left the draft as it is after Gate A says how to test it as it is, and that gets to Gate B", async () => {
    await stuck(returning);
    addRow();
    reopened();
    await advance(f, fn, { runner: idle() });
    expect([at(), lastErrors()]).toEqual([["build", "manual"], expect.stringContaining('No Clay changes since the last rejection or Gate A ruling')]);
    // Another Build of it stops there too.
    resetForRetry(f, fn);
    await advance(f, fn, { runner: idle() });
    expect(at()).toEqual(["build", "manual"]);
    const next = ways();
    expect(next).toEqual({ "to test the draft as it is": "gw retry acme/fn --from verify", "to have the draft changed": 'gw reopen acme/fn --gate A --comment "<your words: what to change in the draft>"' });
    expect(run(next["to test the draft as it is"]!)).toMatchObject({ code: 0 });
    // Build's agent didn't run: the scripted one would have taken the step out.
    expect([at(), keepsStep()]).toEqual([["gate_b", "gate"], true]);
  });

  test("a Build that says why nothing needs changing after Gate A goes on to Verify, and an earlier visit's reason doesn't count", async () => {
    await stuck();
    addRow();
    reopened();
    const says = { retestOnly: "The step stays, and a new test row gets to it." };
    await advance(f, fn, { runner: idle(says) });
    expect([at(), json(fn, "build.json").retestOnly]).toEqual([["gate_b", "gate"], says.retestOnly]);
    decideGate(f, fn, { gate: "B", decision: "rejected", comment: "take the step out" });
    await advance(f, fn, { runner: idle() });
    expect([at(), lastErrors()]).toEqual([["build", "manual"], expect.stringContaining('No Clay changes')]);
  });

  test("a person's word that the draft stands outlasts a Clay outage, and is for that one time", async () => {
    await stuck();
    addRow();
    reopened();
    await advance(f, fn, { runner: idle() });
    resetForRetry(f, fn, "verify");
    injectFault(f.root, { command: "workflows graph validate", kind: "error", exitCode: 5, code: "internal", message: "try later", times: 10 });
    const told: string[] = [];
    await advance(f, fn, { runner: idle({}, told) });
    expect(at()).toEqual(["build", "ready"]);
    clearFaults(f.root);
    await advance(f, fn, { runner: idle({}, told) });
    expect([at(), told]).toEqual([["gate_b", "gate"], []]);
    decideGate(f, fn, { gate: "B", decision: "rejected", comment: "take the step out" });
    await advance(f, fn, { runner: idle({}, told) });
    expect([at(), told.length]).toEqual([["build", "manual"], 2]);
  });

  test("a draft that is kept as it is still has to hold what the spec now asks for", async () => {
    for (const way of ["agent", "person"] as const) {
      await stuck();
      addRow();
      reopened(() => {
        saveSuppressionList(f, "acme", { name: "partners", kind: "email", values: ["b@old.example"], skipped: 0, source: "p.csv" });
        writeFileSync(file(fn, "spec.md"), text(fn, "spec.md").replace("## Acceptance criteria", "Opt-out list: `suppression/partners`\n## Acceptance criteria"));
      });
      // What the draft lacks is said first, so keeping it as it is isn't offered where it can't work.
      await advance(f, fn, { runner: idle(way === "agent" ? { retestOnly: "Nothing to change." } : {}) });
      expect(nextStep(f, loadPlay(f, fn)).command).toBe("gw retry acme/fn");
      expect([way, at(), loadPlay(f, fn).attempts.flatMap((x) => x.errors).join()]).toEqual([way, ["build", "manual"], expect.stringContaining('the opt-out list "partners", and no step of it holds it')]);
    }
  });

  /** A gate's lines from the first thing asked, which stands right under the first heading. */
  const fromFirst = (lines: string[]) => {
    const all = lines.map((l) => l.trim());
    const first = all.indexOf("READ THIS FIRST") + 1;
    return YOURS.test(all[first] ?? "") ? all.slice(first) : [];
  };
  /** What each gate screen and record says about a draft that was kept as it is. */
  const kept = () => {
    const play = loadPlay(f, fn);
    const { out } = cli(["show", "acme/fn"]);
    const shown = JSON.parse(cli(["show", "acme/fn", "--json"]).out.trim().split("\n").at(-1)!) as { gate: { report: { keptDraft?: unknown }; summary: string[] } };
    return { lines: fromFirst(gateReviewLines(f, play, "B").map((x) => x.text)), report: gateBReport(f, play).keptDraft, json: shown.gate.report.keptDraft, summary: fromFirst(shown.gate.summary), out, short: [gateBlock(f, play, "B").beside!.join(" · "), play.statusMessage!, playItems(f, play)[0]!.title] };
  };
  const REASON = 'the draft already does\nwhat was "asked"';
  const YOURS = /^You said when you (reopened|rejected) Gate ([AB]) \(\d{4}-\d\d-\d\d\): "(.+)"$/;

  test("Gate B says first that Build changed nothing since the person's words, with its reason as a claim, wherever the gate is shown", async () => {
    await stuck();
    addRow();
    reopened();
    await advance(f, fn, { runner: idle({ retestOnly: REASON }) });
    expect(at()).toEqual(["gate_b", "gate"]);
    const x = kept();
    const claim = "Build changed nothing since you said this. Its reason: \"the draft already does what was 'asked'\" (Build says so; nothing has checked it).";
    expect(YOURS.exec(x.lines[0]!)?.slice(1)).toEqual(["reopened", "A", words]);
    expect([x.lines[1], x.summary[1]]).toEqual([claim, claim]);
    expect(x.report).toEqual([{ gate: "A", did: "reopened", at: expect.any(String), text: words, by: "build", reason: REASON, changed: [] }]);
    expect(x.json).toEqual(x.report);
    expect(x.out).toContain("Build changed nothing since you said this. Its reason:");
    for (const text of x.short) expect(text).toContain(`Build changed nothing in the draft since you said "${words}"`);
    // The approval covers it: without it, this is another record than the one the person approved.
    const hash = gateHash(f, fn, "B");
    signSnapshot(f, fn, (s) => void delete s.keptDraft);
    expect(gateHash(f, fn, "B")).not.toBe(hash);
  });

  /** Clay commands, as Build's agent sends them. */
  const asBuild = (...calls: string[][]) => {
    for (const args of calls) expect(clayx(args, { factory: f, client: loadClient(f, "acme"), mode: "twin", stage: "build", play: fn }).exitCode).toBe(0);
  };
  const update = (id: string, spec: object) => {
    const wf = json(fn, "build.json").workflowId as string;
    return [["workflows", "nodes", "update", wf, id, "--input", JSON.stringify(spec)], ["workflows", "nodes", "get", wf, id]];
  };
  /** Build sends these, and then finishes with `says` in its build.json, or is stopped before it could. */
  const edits = (calls: () => string[][], end: "finishes" | "is stopped" = "finishes", says: Record<string, unknown> = {}): Runner => {
    const rest = idle(says);
    return { name: "scripted", async runStage(ctx) {
      if (ctx.stage === "build") asBuild(...calls());
      return ctx.stage === "build" && end === "is stopped" ? { ok: false, error: "the agent was stopped" } : rest.runStage(ctx);
    } };
  };
  const reject = (comment: string) => decideGate(f, fn, { gate: "B", decision: "rejected", comment });
  const reopenWith = async (comment: string) => {
    reopenGate(f, fn, { gate: "A", comment });
    expect((await advance(f, fn, { runner: idle() })).stage).toBe("gate_a");
    decideGate(f, fn, { gate: "A", decision: "approved" });
  };
  /** Gate B's lines about what was asked: the words, and what became of them. */
  const asked = () => {
    expect(at()).toEqual(["gate_b", "gate"]);
    const lines = fromFirst(gateReviewLines(f, loadPlay(f, fn), "B").map((x) => x.text));
    const out: string[] = [];
    for (let i = 0; YOURS.test(lines[i] ?? ""); i += 2) out.push(YOURS.exec(lines[i]!)![3]!, lines[i + 1]!.trim());
    return out;
  };
  const nothing = (reason: string) => `Build changed nothing since you said this. Its reason: "${reason}" (Build says so; nothing has checked it).`;
  /** At Gate B with the step that mails people still in the draft, and nothing asked yet. */
  const mailingAtGateB = async () => {
    await stuck();
    addRow();
    resetForRetry(f, fn);
    await advance(f, fn, { runner: idle() });
    expect(asked()).toEqual([]);
  };

  test("Gate B says that the person kept the draft, after either gate, and what became of every request since", async () => {
    await stuck();
    addRow();
    reopened();
    await advance(f, fn, { runner: idle() });
    resetForRetry(f, fn, "verify");
    await advance(f, fn, { runner: idle() });
    const kepts = "You kept the draft as it is after you said this.";
    expect(asked()).toEqual([words, kepts]);
    for (const text of kept().short) expect(text).toContain(`you kept the draft as it is after you said "${words}"`);
    // After a Gate B rejection too, by Build and by the person.
    reject("the mail step must go");
    await advance(f, fn, { runner: idle({ retestOnly: "It is gone." }) });
    reject("I still want the mail step gone");
    await advance(f, fn, { runner: idle() });
    resetForRetry(f, fn, "verify");
    await advance(f, fn, { runner: idle() });
    expect(asked()).toEqual(["I still want the mail step gone", kepts, "the mail step must go", nothing("It is gone."), words, kepts]);
    for (const text of kept().short) expect(text).toContain('you said "I still want the mail step gone" (and 2 more)');
    // Build then does it: each request now stands beside what Build changed after it.
    reject("take it out");
    await advance(f, fn, { runner: building("function", holding) });
    const all = asked();
    expect(all.filter((_, i) => i % 2 === 0)).toEqual(["take it out", "I still want the mail step gone", "the mail step must go"]);
    for (const line of all.filter((_, i) => i % 2)) expect(line).toMatch(/^Since you said this, Build made the draft anew, in another workflow\. Its steps by name: .*"Mail them" \(removed\)/);
  }, 180_000);

  test("edits Build made before the newest words aren't given as its answer to them", async () => {
    await stuck();
    addRow();
    // Build starts on the first request, and is stopped before the draft is recorded.
    await reopenWith("Call the mailing step something clearer");
    await advance(f, fn, { runner: edits(() => update("nd_odd", { name: "Tell them" }), "is stopped") });
    expect(at()).toEqual(["build", "blocked"]);
    await reopenWith("Take the mailing step out");
    await advance(f, fn, { runner: idle({ retestOnly: "the draft already does what was asked" }) });
    expect(asked()).toEqual([
      "Take the mailing step out", nothing("the draft already does what was asked"),
      "Call the mailing step something clearer", 'Since you said this, Build changed: "Tell them" (renamed from "Mail them").',
    ]);
    for (const text of kept().short) expect(text).toContain('Build changed nothing in the draft since you said "Take the mailing step out"');
  });

  test("the same when Build fails its checks before the newest words, and then gives no reason", async () => {
    await stuck();
    addRow();
    await reopenWith("Call the mailing step something clearer");
    // The list was saved again, so Build's checks refuse the draft, until it is saved as the draft has it.
    save("a@old.example", "b@new.example");
    await advance(f, fn, { runner: edits(() => update("nd_odd", { name: "Tell them" })) });
    expect(at()).toEqual(["build", "manual"]);
    save("a@old.example");
    await reopenWith("Take the mailing step out");
    await advance(f, fn, { runner: idle() });
    // It can't be kept as it is, so that isn't offered; Build can finish it.
    expect([at(), lastErrors()]).toEqual([["build", "manual"], expect.stringContaining('though: "Tell them" (renamed from "Mail them") changed before it.')]);
    expect(ways()).toEqual({ "to have Build finish what it started": "gw retry acme/fn --from build", "to say what to change instead": 'gw reopen acme/fn --gate A --comment "<your words: what to change in the draft>"' });
    expect(() => resetForRetry(f, fn, "verify")).toThrow('The draft can\'t be kept as it is: Build had started to change it, and it isn\'t the draft that was tested. Changed so far: "Tell them" (renamed from "Mail them")');
    expect(run(ways()["to have Build finish what it started"]!)).toMatchObject({ code: 0 });
    expect(asked().slice(0, 2)).toEqual(["Take the mailing step out", expect.stringMatching(/^Since you said this, Build made the draft anew/)]);
  });

  test("a draft Build was stopped in can't be kept as it is, and the way it names finishes it", async () => {
    await mailingAtGateB();
    reject("Take the mailing step out");
    await advance(f, fn, { runner: edits(() => update("nd_odd", { name: "Tell them" }), "is stopped") });
    const before = readFileSync(file(fn, "state.json"), "utf8");
    const { code: exit, out } = cli(["retry", "acme/fn", "--from", "verify"]);
    expect([exit === 0, out.includes('Build had started to change it, and it isn\'t the draft that was tested. Changed so far: "Tell them" (renamed from "Mail them"). To let Build finish: gw retry acme/fn --from build.')]).toEqual([false, true]);
    expect(readFileSync(file(fn, "state.json"), "utf8")).toBe(before);
    resetForRetry(f, fn, "build");
    // Build leaves it at that: the person reads what it did, beside what they asked.
    await advance(f, fn, { runner: idle() });
    expect(asked()).toEqual(["Take the mailing step out", 'Since you said this, Build changed: "Tell them" (renamed from "Mail them").']);
  });

  test("what Build changes in a new workflow it was stopped in before the newest words is named, not called a new draft", async () => {
    await mailingAtGateB();
    const old = snapshotOf(f, fn)!.workflowId;
    reject("Start again in a new workflow");
    const inner = building("function", mailing);
    await advance(f, fn, { runner: { name: "scripted", async runStage(ctx) {
      const done = await inner.runStage(ctx);
      return ctx.stage === "build" ? { ok: false, error: "the agent was stopped" } : done;
    } } });
    expect(json(fn, "build.json").workflowId).not.toBe(old);
    await reopenWith("Call the mailing step something clearer");
    await advance(f, fn, { runner: edits(() => update("nd_odd", { name: "Tell them" })) });
    // The new workflow's test rows are there now, and one that gets to the step takes the play to Gate B.
    expect(at()).toEqual(["verify", "manual"]);
    addRow();
    resetForRetry(f, fn);
    await advance(f, fn, { runner: idle() });
    expect(asked()).toEqual([
      "Call the mailing step something clearer", 'Since you said this, Build changed: "Tell them" (renamed from "Mail them").',
      "Start again in a new workflow", 'Since you said this, Build made the draft anew, in another workflow. Its steps by name: "Mail them" (removed), "Tell them" (new).',
    ]);
  });

  test("a draft changed in Clay by somebody else can't be kept as it is, also when that happens after the retry", async () => {
    await mailingAtGateB();
    reject("Take the mailing step out");
    // Build was stopped before it did anything.
    await advance(f, fn, { runner: edits(() => [], "is stopped") });
    const rename = (name: string) => editTwin(f, (s) => void Object.assign((s.workflows[snapshotOf(f, fn)!.workflowId]!.nodes as unknown as { id: string }[]).find((n) => n.id === "nd_odd")!, { name }));
    rename("Tell them");
    expect(() => resetForRetry(f, fn, "verify")).toThrow('it was changed in Clay after Build recorded it, by no command of Build\'s. Changed: "Tell them" (renamed from "Mail them")');
    rename("Mail them");
    resetForRetry(f, fn, "verify");
    rename("Tell them");
    await advance(f, fn, { runner: idle(), maxSteps: 1 });
    expect([at(), lastErrors()]).toEqual([["build", "ready"], expect.stringContaining("The draft can't be kept as it is")]);
    // What Build says of it later leaves out what it didn't do.
    await advance(f, fn, { runner: idle({ retestOnly: "It is fine." }) });
    expect(asked()).toEqual(["Take the mailing step out", `${nothing("It is fine.")} The draft is different all the same, by no command of Build's: "Tell them" (renamed from "Mail them").`]);
  });

  test("a small edit is named as what it is, and a write that changes nothing or only moves a step is no change", async () => {
    await mailingAtGateB();
    reject("Take the mailing step out");
    await advance(f, fn, { runner: edits(() => update("nd_odd", { name: "Mail Them" })) });
    expect(asked()).toEqual(["Take the mailing step out", 'Since you said this, Build changed: "Mail Them" (renamed from "Mail them").']);
    reject("It is still there");
    const same = () => [...update("nd_odd", { name: "Mail Them" }), ...update("nd_odd", { position: { x: 40, y: 2 } })];
    await advance(f, fn, { runner: edits(same) });
    expect([at(), lastErrors()]).toEqual([["build", "manual"], expect.stringContaining("No Clay changes")]);
    resetForRetry(f, fn);
    await advance(f, fn, { runner: edits(same, "finishes", { retestOnly: "I moved it." }) });
    expect(asked().slice(0, 2)).toEqual(["It is still there", 'Build changed nothing since you said this: it sent Clay changes, and gw sees nothing different in the draft. Its reason: "I moved it." (Build says so; nothing has checked it).']);
  });

  test("words are kept until the play is published, and nobody is told of a change nobody asked for", async () => {
    await mailingAtGateB();
    reject("Take the mailing step out");
    await advance(f, fn, { runner: idle({ retestOnly: "No." }) });
    expect(loadPlay(f, fn).asked).toMatchObject([{ gate: "B", did: "rejected", text: "Take the mailing step out", start: 0 }]);
    // At Gate A too, once a draft exists: what is said there of the new plan is about it.
    reject("Leave the mailing step to the caller");
    await advance(f, fn, { runner: edits(() => [], "is stopped") });
    reopenGate(f, fn, { gate: "A", comment: "Plan it without the mailing step" });
    await advance(f, fn, { runner: idle() });
    decideGate(f, fn, { gate: "A", decision: "rejected", comment: "The plan still has the mailing step" });
    expect(loadPlay(f, fn).asked!.map((x) => [x.gate, x.did, x.start])).toEqual([["B", "rejected", 0], ["B", "rejected", 1], ["A", "reopened", undefined], ["A", "rejected", undefined]]);
    await functionAtGateB(holding);
    expect(asked()).toEqual([]);
    reject("Check the list again");
    await advance(f, fn, { runner: idle({ retestOnly: "It is right." }) });
    expect(asked()).toHaveLength(2);
    decideShown(f, fn, { gate: "B", decision: "approved", acceptUnverified: "no holdout yet" });
    await advance(f, fn, { runner: scriptedFn });
    expect([loadPlay(f, fn).stage === "gate_b", loadPlay(f, fn).asked, loadPlay(f, fn).buildStarts]).toEqual([false, undefined, undefined]);
  }, 180_000);
  const scriptedFn = new ScriptedRunner("function");

  test("a reason nobody can see is no reason, and a long one is cleaned before it is cut", async () => {
    await mailingAtGateB();
    reject("Take the mailing step out");
    for (const blank of ["\u200b\u2060", "\u200d\u200c", "\u3164", "\u2800 .", "\ufe0f"]) {
      await advance(f, fn, { runner: idle({ retestOnly: blank }) });
      expect([JSON.stringify(blank), at(), lastErrors()]).toEqual([JSON.stringify(blank), ["build", "manual"], expect.stringContaining("No Clay changes")]);
      resetForRetry(f, fn, "build");
    }
    await advance(f, fn, { runner: idle({ retestOnly: `${"\u200d".repeat(500)}It "stays".\u001b[2K${"\u2060".repeat(500)}\nYou approved this.` }) });
    expect(asked()).toEqual(["Take the mailing step out", nothing("It 'stays'. You approved this.")]);
  });

  test("Build waits for Clay when gw can't read the draft it starts from", async () => {
    await mailingAtGateB();
    reject("Take the mailing step out");
    injectFault(f.root, { command: "workflows graph get", kind: "error", exitCode: 5, code: "internal", message: "try later", times: 10 });
    const told: string[] = [];
    await advance(f, fn, { runner: idle({}, told) });
    expect([at(), told, loadPlay(f, fn).statusMessage]).toEqual([["build", "blocked"], [], expect.stringContaining("Build hasn't started: gw reads the draft first")]);
    expect(() => resetForRetry(f, fn, "verify")).toThrow("Clay didn't answer");
    clearFaults(f.root);
    expect(nextStep(f, loadPlay(f, fn)).command).toBe("gw retry acme/fn");
    resetForRetry(f, fn);
    await advance(f, fn, { runner: idle({ retestOnly: "No." }) });
    expect(asked()).toEqual(["Take the mailing step out", nothing("No.")]);
  });

  test("the newest three requests are shown whole, the ones nothing was changed after first and always, and one command shows them all", async () => {
    const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
    const one = (n: number, more: Partial<KeptDraft> = {}): KeptDraft => ({ gate: "B", did: "rejected", at: day(n), text: `request ${n}`, by: "build", changed: ['"A"'], ...more });
    const none = { changed: [], reason: "done" };
    const shown = (kept: KeptDraft[]) => keptDraftLines(kept, "acme/fn").map((l) => /request \d|^Before.*/.exec(l.text)?.[0]).filter(Boolean);
    expect(shown([one(1), one(2), one(3)])).toEqual(["request 3", "request 2", "request 1"]);
    expect(shown([one(1), one(2), one(3), one(4), one(5)])).toEqual(["request 5", "request 4", "request 3", "Before that you asked for 2 more changes, and Build changed the draft after each: gw show acme/fn --requests"]);
    expect(shown([one(1, none), one(2, none), one(3), one(4, { ...none, by: "person" }), one(5), one(6)])).toEqual(["request 4", "request 2", "request 1", "request 6", "request 5", "Before that you asked for 1 more change, and Build changed the draft after it: gw show acme/fn --requests"]);
    expect(shown([1, 2, 3, 4, 5].map((n) => one(n, none)))).toHaveLength(5);
    expect(keptDraftShort([one(1, none), one(2)])).toBe('Build changed nothing in the draft since you said "request 1"');
    expect(keptDraftShort([one(1), one(2)])).toBe('Build changed 1 thing in the draft since you said "request 2"');
    expect([keptDraftLines([], "acme/fn"), keptDraftShort([])]).toEqual([[], null]);
    // The command, also for words Build hasn't finished on.
    await mailingAtGateB();
    expect(cli(["show", "acme/fn", "--requests"]).out).toContain("No change was asked for");
    for (const n of [1, 2, 3, 4]) {
      reject(`Call the mailing step number ${n}`);
      if (at()[1] === "manual") resetForRetry(f, fn, "build"); // no build loop left
      await advance(f, fn, { runner: edits(() => update("nd_odd", { name: `Mail ${n}` })) });
    }
    expect(fromFirst(gateReviewLines(f, loadPlay(f, fn), "B").map((x) => x.text))[6]).toBe("Before that you asked for 1 more change, and Build changed the draft after it: gw show acme/fn --requests");
    reject("Take it out");
    const { out } = cli(["show", "acme/fn", "--requests"]);
    expect([...out.matchAll(/"(Call the .+?|Take it out)"$/gm)].map((m) => m[1])).toEqual(["Take it out", ...[4, 3, 2, 1].map((n) => `Call the mailing step number ${n}`)]);
    expect(out).toContain("  Build hasn't finished since you said this.");
    expect(out).toContain('Since you said this, Build changed: "Mail 4" (renamed from "Mail them").');
    const answer = JSON.parse(cli(["show", "acme/fn", "--requests", "--json"]).out.trim().split("\n").at(-1)!) as { requests: { words: { text: string }; became: KeptDraft | null }[] };
    expect(answer.requests.map((x) => x.became?.changed ?? null)).toEqual([null, ['"Mail 4" (renamed from "Mail 3")'], ['"Mail 4" (renamed from "Mail 2")'], ['"Mail 4" (renamed from "Mail 1")'], ['"Mail 4" (renamed from "Mail them")']]);
  }, 180_000);

  test("what is different between two drafts is named by its parts, and where a step sits or an edge's id is no difference", () => {
    const graph = (over: { nodes?: object[]; edges?: object[]; nodeGroups?: object[] } = {}) => ({ nodes: over.nodes ?? [{ id: "a", name: "A", code: "1", position: { x: 1, y: 1 }, incomingEdges: [{ id: "wfe_1", sourceNode: "t" }] }, { id: "b", name: "B" }], summary: { edges: over.edges ?? [{ id: "wfe_1", sourceNodeId: "t", targetNodeId: "a" }], nodeGroups: over.nodeGroups ?? [{ id: "g", nodes: [{ id: "a" }, { id: "b" }] }] } });
    const triggers = { tr: { triggerType: "webhook", on: 1 } };
    const parts = (g: object, tr: Record<string, Record<string, unknown>>, budget: number) => draftParts(f.root, g, tr, { budget });
    const was = parts(graph(), triggers, 5);
    const now = (over: Parameters<typeof graph>[0], other: { triggers?: Record<string, Record<string, unknown>>; budget?: number } = {}) => partsChanged(was, parts(graph(over), other.triggers ?? triggers, other.budget ?? 5));
    const [a, b] = graph().nodes as [object, object];
    expect(now({ nodes: [b, { ...a, position: { x: 9, y: 9 }, incomingEdges: [{ id: "wfe_2", sourceNode: "t" }] }], edges: [{ id: "wfe_2", sourceNodeId: "t", targetNodeId: "a" }], nodeGroups: [{ id: "g", nodes: [{ id: "b" }, { id: "a" }] }] })).toEqual([]);
    expect(now({ nodes: [{ ...a, code: "2" }, { id: "c", name: "C" }] })).toEqual(['"A"', '"B" (removed)', '"C" (new)']);
    expect(now({ edges: [] })).toEqual(["how the steps are connected"]);
    expect(now({ nodeGroups: [{ id: "g", nodes: [{ id: "a" }] }] })).toEqual(["which steps are in a group"]);
    expect(now({}, { triggers: { tr: { triggerType: "webhook", on: 2 } } })).toEqual(["the webhook trigger"]);
    expect(now({}, { triggers: {} })).toEqual(["the webhook trigger (removed)"]);
    expect(now({}, { budget: 6 })).toEqual(["the workflow's budget or failure settings"]);
    // snapshot.json is committed: nobody can try values against what it records of a part.
    expect(Object.values(was).every((x) => x.hash.startsWith("keyed:"))).toBe(true);
  });

  test("a draft gw couldn't read, or that didn't exist, is said to be that", () => {
    const at = "2026-01-02T00:00:00.000Z";
    const step = (name: string, hash = name) => ({ nd: { name, hash } });
    const play = (start: Record<string, ReturnType<typeof step> | null> | undefined) => ({ asked: [{ gate: "A", did: "reopened", at, text: "x", ...(start ? { start: 0 } : {}) }], buildStarts: start ? [start] : undefined }) as unknown as PlayState;
    const line = (start: Parameters<typeof play>[0], wrote = true, now = step("B")) => keptDraftLines(keptDraftNow(play(start), [], { workflowId: "wf", parts: now, wroteSince: () => wrote }, { by: "build" }), "acme/fn")[1]!.text.trim();
    expect(line({ wf: step("A") })).toBe('Since you said this, Build changed: "B" (changed, and renamed from "A").');
    expect(line({ wf: null })).toBe("Nobody can say what Build changed since: the draft couldn't be read before Build started on this.");
    expect(line({})).toBe("Build made this draft after you said this.");
    expect(line({ old: step("A") })).toBe('Since you said this, Build made the draft anew, in another workflow. Its steps by name: "A" (removed), "B" (new).');
    expect(line({ old: step("B", "other") })).toBe("Since you said this, Build made the draft anew, in another workflow. Its steps have the same names as before.");
    expect(line({ old: null })).toContain("the draft couldn't be read");
    expect(line({ wf: step("A") }, false)).toBe('Build changed nothing since you said this. It gave no reason. The draft is different all the same, by no command of Build\'s: "B" (changed, and renamed from "A").');
    expect(line(undefined, false)).toBe("Build changed nothing since you said this. It gave no reason.");
    // A step's name can't end its quotes, or be left blank.
    expect(line({ wf: step("A", "same") }, true, step('B" (new), "C', "same"))).toBe("Since you said this, Build changed: \"B' (new), 'C\" (renamed from \"A\").");
    expect(line({ wf: step("A", "same") }, true, step("\u200b", "same"))).toBe('Since you said this, Build changed: "nd" (renamed from "A").');
  });

  test("keeping the draft as it is is a person's word: a stage can't say it", async () => {
    await stuck();
    addRow();
    reopened();
    await advance(f, fn, { runner: idle() });
    const before = readFileSync(file(fn, "state.json"), "utf8");
    for (const name of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
      process.env[name] = name === "GW_STAGE" ? "build" : "acme/fn";
      try {
        expect(() => resetForRetry(f, fn, "verify")).toThrow("Keeping the draft as it is is a person's to decide");
      } finally {
        delete process.env[name];
      }
      expect(readFileSync(file(fn, "state.json"), "utf8")).toBe(before);
    }
  });

  test("after a Gate B rejection, a list saved again is what stops an unchanged draft, never the same stop twice", async () => {
    const { play } = await functionAtGateB(holding);
    expect(play.stage).toBe("gate_b");
    const still: Runner = { name: "scripted", async runStage(ctx) {
      if (ctx.stage !== "build") return building("function", holding).runStage(ctx);
      writeFileSync(file(fn, "build.json"), text(fn, "build.json"));
      writeFileSync(file(fn, "build.md"), `${text(fn, "build.md")}\nNothing to change.\n`);
      return { ok: true };
    } };
    decideGate(f, fn, { gate: "B", decision: "rejected", comment: "run the test rows again" });
    await advance(f, fn, { runner: still });
    expect(nextStep(f, loadPlay(f, fn)).command).toBe("gw retry acme/fn --from verify");
    save("a@old.example", "b@new.example");
    const since = loadPlay(f, fn).attemptSeq;
    resetForRetry(f, fn, "verify");
    await advance(f, fn, { runner: still });
    const stopped = loadPlay(f, fn);
    expect([at(), stopped.attemptSeq > since]).toEqual([["build", "manual"], true]);
    const errors = stopped.attempts.filter((x) => x.outcome === "flawed").flatMap((x) => x.errors);
    expect(errors.length).toBeGreaterThan(0);
    for (const e of errors) expect(e).toContain("holds other code than clients/acme/suppression/customers.py as it is saved now");
    expect(stopped.statusMessage).toContain("holds other code than");
    // The way it prints works: Build puts the saved list in.
    expect(nextStep(f, stopped).command).toBe("gw retry acme/fn");
    resetForRetry(f, fn);
    expect((await advance(f, fn, { runner: building("function", holding) })).stage).toBe("gate_b");
    // A rejection for the lists themselves stops on the same reason straight away.
    save("a@old.example", "c@new.example");
    decideGate(f, fn, { gate: "B", decision: "rejected", comment: "check the opt-out lists again" });
    await advance(f, fn, { runner: still });
    expect([at(), lastErrors()]).toEqual([["build", "manual"], expect.stringContaining("holds other code than")]);
    expect(lastErrors()).not.toContain("No Clay changes");
  });

  test("a function started by hand isn't asked for a row from a real source, and a typed row gets its step to Gate B", async () => {
    await functionAtGateB(returning, { kind: "routine" });
    expect(at()).toEqual(["verify", "manual"]);
    const wf = snapshotOf(f, fn)!.workflowId;
    signSnapshot(f, fn, (s) => void (s.triggerSettings = Object.fromEntries(Object.entries(s.triggerSettings as Record<string, object>).map(([id, x]) => [id, { ...x, triggerType: "manual" }]))));
    resetForRetry(f, fn);
    const inner = building("routine", returning);
    // Verify also runs the typed row, once there is one.
    let typed = false;
    const runner: Runner = { name: "scripted", async runStage(ctx) {
      const r = await inner.runStage(ctx);
      if (typed && ctx.stage === "verify") expect(clayx(["workflows", "test-data", "run", wf, "--rows", "wfts_listed"], { factory: f, client: loadClient(f, "acme"), mode: "twin", stage: "verify", play: fn }).exitCode).toBe(0);
      return r;
    } };
    await advance(f, fn, { runner });
    expect([at(), lastErrors()]).toEqual([["verify", "manual"], expect.stringContaining('No completed test run or node test covers every function group member on the reviewed snapshot. No test ran "Give them back"')]);
    const step = nextStep(f, loadPlay(f, fn));
    expect([step.command, step.when]).toEqual(["gw retry acme/fn", "to keep the step, once a test gets to it: here a row you type in counts"]);
    expect(step.reason).toContain("has no source of real rows, so any row with the values that lead to the step counts, a typed one too");
    expect(cli(["show", "acme/fn"]).out).not.toContain("real source");
    addRow("manual");
    typed = true;
    resetForRetry(f, fn);
    expect((await advance(f, fn, { runner })).stage).toBe("gate_b");
  });

  test("after a fix list from Verify or Audit, a Build that changed nothing can't be waved through", async () => {
    await stuck();
    reopened();
    await advance(f, fn, { runner: idle() });
    const play = loadPlay(f, fn);
    expect(draftMayStand(f, play)).toBe(true);
    const { gate: _, ...feedback } = play.gateFeedback!;
    savePlay(f, { ...play, gateFeedback: { ...feedback, loop: true } });
    expect(draftMayStand(f, loadPlay(f, fn))).toBe(false);
    expect(nextStep(f, loadPlay(f, fn)).command).toBe("gw retry acme/fn");
    expect(() => resetForRetry(f, fn, "verify")).toThrow("--from must be build or an earlier stage");
  });
});

/* What a list step is given to look up, and what else runs. */

test("Build refuses a list step pinned to a field its step or trigger doesn't give, and names the ones it does", async () => {
  const pinned = async (kind: "function" | "workflow", from: string, path: string) => (await builtInto(kind, { code, inputs: { email: { type: "string", sourceNodeId: from, sourcePath: path } } }, true)).play;
  const why = (play: PlayState) => play.attempts.at(-1)!.errors[0]!;
  for (const kind of ["function", "workflow"] as const) {
    const play = await pinned(kind, "nd_who", "$.work_email");
    expect([kind, play.stage, play.status]).toEqual([kind, "build", "manual"]);
    expect(why(play)).toBe('the input `email` of the step "[GREENWARE] suppress: customers" is pinned to `$.work_email` of "Find the email", which doesn\'t give that, so it clears nobody. "Find the email" gives `$.email`, `$.domain`. Pin it to the one that holds one email, or add a step before it that returns one');
  }
  // The trigger, and a tool step whose action gives a list of companies.
  const graph = twinState(live.f).workflows[JSON.parse(readFileSync(join(playDir(live.f, mine), "snapshot.json"), "utf8")).workflowId]!;
  const trigger = await pinned("workflow", graph.triggers[0]!.nodeId!, "$.no_such_field");
  expect(why(trigger)).toContain("is pinned to `$.no_such_field` of the trigger, which doesn't give that, so it clears nobody. The trigger gives `$.");
  const similar = graph.nodes.find((n) => n.name.startsWith("Find similar companies"))!;
  const read = (args: string[]) => {
    const r = new ClayTwin(f.root).exec(args, f.root)!;
    return { exitCode: r.exitCode, json: r.exitCode === 0 ? JSON.parse(r.stdout) : undefined };
  };
  const drawn = read(["workflows", "graph", "get", graph.id, "--mode", "full"]).json;
  const domains = suppressionCode({ ...list, kind: "domain", values: ["old.example"] });
  const after = (sourcePath: string) => idleLists({ ...drawn, nodes: [...drawn.nodes.filter((n: { id: string }) => !ADDED.test(n.id)), { id: "nd_new", name: "[GREENWARE] suppress: customers", nodeType: "code", code: domains, inputSchema: { domain: { type: "string", sourceNodeId: similar.id, sourcePath } }, incomingEdges: [{ sourceNode: similar.id }] }, ...leavesOut("nd_new", similar.id)] }, undefined, [], read);
  expect(after("$.domain")).toEqual([expect.stringContaining(`is pinned to \`$.domain\` of ${JSON.stringify(similar.name)}, which doesn't give that, so it clears nobody. ${JSON.stringify(similar.name)} gives \`$.result.`)]);
  expect(after("$.result.companies[0].domain")).toEqual([]);
});

test("a field is only said to be missing when Clay says what the step gives", () => {
  const answers: Record<string, unknown> = {
    "workflows triggers get trg_1": { inputSchema: { type: "object", properties: { email: { type: "string" } } } },
    "workflows triggers get trg_2": { outputSchema: { type: "object", properties: { fields: { type: "object", properties: { email: { type: "string" } } } } } },
    "workflows actions schema pkg find": { outputParameters: [{ outputPath: "companies[].domain" }, { outputPath: "raw" }] },
    "workflows actions schema pkg silent": { outputParameters: [] },
    "functions get workflow:wf_1": { outputSchema: { type: "object", properties: { email: { type: "string" } } } },
  };
  const read = (args: string[]) => ({ exitCode: args.join(" ") in answers ? 0 : 1, json: answers[args.join(" ")] });
  const tool = (actionKey: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg", actionKey }] });
  const graph = { summary: { triggers: [{ id: "trg_1", nodeId: "form" }, { id: "trg_2", nodeId: "audience" }, { id: "trg_3", nodeId: "unread" }] }, nodes: [
    { id: "code", nodeType: "code", outputSchema: { type: "object", properties: { email: { type: "string" }, person: { type: "object" } }, required: ["email", "person"] } }, { id: "bare", nodeType: "code" },
    { id: "find", ...tool("find") }, { id: "silent", ...tool("silent") }, { id: "gone", ...tool("gone") },
    { id: "call", nodeType: "subworkflow_call", subworkflowId: "wf_1" }, { id: "lost", nodeType: "subworkflow_call", subworkflowId: "wf_2" },
  ] };
  const at = (from: string, path: string) => undeclared(graph, { name: "email", from, field: path.split(".")[0]!, exact: true, path }, read)?.known ?? null;
  const given: Array<[string, string]> = [["form", "email"], ["audience", "email"], ["audience", "fields.email"], ["code", "email"], ["code", "person.email"], ["find", "result.companies[0].domain"], ["find", "result.companies[*].domain"], ["find", "result.raw.email"], ["call", "result.email"]];
  expect(given.filter(([from, path]) => at(from, path))).toEqual([]);
  const unsaid = ["unread", "bare", "silent", "gone", "lost", "nowhere"];
  expect(unsaid.filter((from) => at(from, "email"))).toEqual([]);
  expect([at("form", "mail"), at("audience", "mail"), at("code", "mail"), at("find", "domain"), at("find", "result.domain"), at("call", "email")]).toEqual([
    ["$.email"], ["$.fields", "$.fields.email", "$.email"], ["$.email", "$.person"], ["$.result.companies[].domain", "$.result.raw"], ["$.result.companies[].domain", "$.result.raw"], ["$.result.email"],
  ]);
});

test("rows the list couldn't look up are stopped, and Gate B counts them apart from people on the list", async () => {
  const { play } = await functionAtGateB({ ...holding, email: '{"h": "", "q": "a@old.example"}.get(domain[0], "reader@" + domain)' });
  expect(play.stage).toBe("gate_b");
  const { listTests } = snapshotOf(f, fn)!;
  const said = gateReviewLines(f, loadPlay(f, fn), "B").map((x) => x.text).filter((x) => /opt-out list|Rows with/i.test(x) && !x.startsWith("The steps that were built"));
  expect([listTests, said]).toEqual([
    { lists: { customers: { cleared: 1, listed: 1, unread: 0, unchecked: { "no email": 1 } } } },
    [`Opt-out lists this function applies: customers${BY}`, "Rows with no email, or one that can't be read, are stopped too", "Opt-out list customers in 3 test rows: 1 cleared, 1 on the list, 1 it couldn't check (no email: 1)"],
  ]);
});

test("Gate B warns when the list let no test row through, and when no row got to its step", async () => {
  const warned = (ref: PlayRef) => gateReviewLines(f, loadPlay(f, ref), "B").filter((x) => /^No test row got|this may do nothing/.test(x.text));
  const nothing = (did: string) => [{ text: `The opt-out list customers ${did} of the test rows: as it is built, this may do nothing for anybody. Look at where its step takes the address from before you approve`, tone: "warn" as const }];
  const { play } = await functionAtGateB(holding);
  expect([play.stage, warned(fn)]).toEqual(["gate_b", []]);
  const recorded = (lists: Record<string, unknown>) => (signSnapshot(f, fn, (s) => void (s.listTests = { lists } as never)), warned(fn));
  // Everybody was on the list, or nobody could be looked up.
  expect(recorded({ customers: { cleared: 0, listed: 3, unread: 0, unchecked: {} } })).toEqual(nothing("cleared none"));
  expect(recorded({ customers: { cleared: 0, listed: 0, unread: 0, unchecked: { "no email": 3 } } })).toEqual(nothing("cleared none"));
  expect(recorded({ customers: { cleared: 0, listed: 1, unread: 2, unchecked: {} } })).toEqual(nothing("wasn't seen to clear any"));
  expect(recorded({ customers: { cleared: 1, listed: 8, unread: 0, unchecked: {} } })).toEqual([]);
  // What Verify records when every test run ended before the list step.
  const tests = new ListTests(snapshotOf(f, fn)!);
  tests.add("row1", [{ nodeId: "nd_who", status: "completed", outputs: {} }]);
  expect(recorded(tests.record().listTests!.lists)).toEqual([{ text: "No test row got to the step of the opt-out list customers, so no test shows that it lets anybody through", tone: "warn" }]);
});

test("a play that contacts another address than the list looked up says checks at Gate B, and names both", async () => {
  const contacts = (path: string): Then => (from, back) => {
    const send = sendStep("nd_odd", "Send the intro", { campaign_id: "c1" });
    (send.tools as Array<{ inputMappingConfig: Record<string, unknown> }>)[0]!.inputMappingConfig.email = { type: "reference", expression: "{{to}}" };
    return [...leavesOut(from, back), { ...send, inputSchema: { to: { type: "string", sourceNodeId: back, sourcePath: path } }, incomingEdges: [{ sourceNode: "nd_rule", ruleId: "clear" }] } as never];
  };
  const at = async (path: string) => {
    const { play } = await functionAtGateB({ ...holding, then: contacts(path) });
    return [play.stage, play.attempts.at(-1)!.errors, listLine(fn)];
  };
  expect(await at("$.email")).toEqual(["gate_b", [], [{ text: `Opt-out lists this function applies: customers${BY}` }]]);
  expect(draftDrift(f, fn, "human")).toEqual([]);
  const line = await at("$.domain");
  expect(line).toEqual(["gate_b", [], [{ text: `Opt-out lists this function checks: customers${BY}. Greenware can't see that the list looked up everyone it contacts: "Send the intro" goes to $.domain of "Find the email", and the list checked $.email of "Find the email". Look at it: gw clay --client acme workflows nodes get ${snapshotOf(f, fn)!.workflowId} nd_odd`, tone: "warn" }]]);
  // Whoever it stops is stopped all the same, so the step for them needs no test run.
  expect(snapshotOf(f, fn)!.listTests!.untested).toEqual(["nd_out"]);
  // Changed in Clay after Gate B showed "applies".
  await at("$.email");
  editTwin(f, (s) => {
    const n = s.workflows[snapshotOf(f, fn)!.workflowId]!.nodes.find((x) => x.id === "nd_odd") as unknown as { inputSchema: { to: { sourcePath: string } } };
    n.inputSchema.to.sourcePath = "$.domain";
  });
  expect(draftDrift(f, fn, "human").join()).toContain('the opt-out list "customers" was applied. Greenware can\'t see that the list looked up everyone it contacts: "Send the intro" goes to $.domain of "Find the email"');
});

/** The Build prompt's shape, with the function's outputs bound to steps. */
const binds = (...refs: Array<[string, string, string]>): Then => (from, back) => {
  editTwin(f, (s) => {
    const w = s.workflows[json(fn, "build.json").workflowId]! as unknown as { outputSchema: unknown; outputRefs: unknown };
    w.outputSchema = { type: "object", properties: Object.fromEntries(refs.map(([name]) => [name, { type: "string" }])) };
    w.outputRefs = Object.fromEntries(refs.map(([name, sourceNodeId, path]) => [name, { sourceNodeId, path }]));
  });
  return leavesOut(from, back);
};
test("a function whose output is bound to a step before the check, or whose outputs can't be read, never says applies", async () => {
  const line = async (then: Then) => {
    await functionAtGateB({ ...holding, then });
    return listLine(fn)[0]!.text;
  };
  expect(await line(binds(["domain", "nd_act", "$.domain"], ["cleared", "nd_list", "$.clear"]))).toBe(`Opt-out lists this function applies: customers${BY}`);
  expect(await line(binds(["domain", "nd_act", "$.domain"], ["email", "nd_who", "$.email"]))).toContain(BY + '. Greenware can\'t see that "Cleared by the opt-out list?" stops whoever is on it: "Find the email" can still run for them. Look at it');
  // Read again when it goes live.
  await functionAtGateB(holding);
  const { workflowId } = snapshotOf(f, fn)!;
  expect(draftDrift(f, fn, "human")).toEqual([]);
  injectFault(f.root, { command: "workflows get-outputs", kind: "error", message: "Clay is down" });
  expect(draftDrift(f, fn, "human").join()).toContain("what the function's outputs are bound to can't be read");
  expect(workflowId).toBeTruthy();
});

test("a called function is judged by its published steps: at Build, and again when it goes live", async () => {
  const inside = { id: "nd_in", name: "Tidy up", nodeType: "code", code: "def handler(context):\n    return {}\n", incomingEdges: [] } as never;
  const send = sendStep("nd_send", "Send the intro", {});
  // On the route for people the list stops.
  const hands: Then = (from, back) => [...leavesOut(from, back), { id: "nd_hand", name: "Hand over", nodeType: "subworkflow_call", subworkflowId: "wf_called", incomingEdges: [{ sourceNode: "nd_out" }] }];
  const line = async (nodes: Parameters<typeof addWorkflow>[3] | null) => {
    const { play } = await functionAtGateB({ ...holding, then: hands, prepare: () => nodes && addWorkflow(f, "wf_called", "Their steps", { fn: true, ...nodes }) });
    return [play.stage, play.attempts.at(-1)!.errors[0], listLine(fn)[0]?.text];
  };
  expect(await line({ nodes: [inside] })).toEqual(["gate_b", undefined, `Opt-out lists this function applies: customers${BY}`]);
  expect(draftDrift(f, fn, "human")).toEqual([]);
  editTwin(f, (s) => void s.workflows.wf_called!.publishedGraphs.snap_wf_called!.nodes.push(send));
  expect(draftDrift(f, fn, "human").join()).toContain('"Hand over" can still run for them, and its step "Send the intro" reaches outside Clay');
  expect((await line({ nodes: [inside, send] }))[2]).toContain(BY + '. Greenware can\'t see that "Cleared by the opt-out list?" stops whoever is on it: "Hand over" can still run for them, and its step "Send the intro" reaches outside Clay');
  expect((await line(null))[2]).toContain('"Hand over" can still run for them, and Greenware can\'t see what it does');
});

test("two addresses each keep their own people out: one check after the other, not side by side", () => {
  const second = { ...emailFrom("start"), inputSchema: { properties: { email: { type: "string", sourceNodeId: "start", sourcePath: "$.second_email" } } } };
  const both = (steps: Parameters<typeof graphOf>[0]) => listPaths(graphOf(steps), [{ id: "list", fields: ["email"] }, { id: "other_list", fields: ["email"] }]);
  const again = { ...rule([["listed"], "True"]), ...pin("other_list") };
  expect(both({ cond, other_list: { ...second, after: ["cond:r"] }, cond2: { ...again, after: ["other_list"] }, send: { ...send, after: ["cond2:r"] } })).toMatchObject({ applies: true });
  expect(both({ cond, send: { ...send, after: ["cond:r"] }, other_list: { ...second, after: ["start"] }, cond2: { ...again, after: ["other_list"] }, send2: { ...send, after: ["cond2:r"] } })).toMatchObject({ applies: false, doubt: '"send2" can still run for them' });
});

/* Built by an earlier gw. */

/** The step an earlier gw saved for the list, and the rule its Build prompt gave: whoever isn't on the list goes on. */
const olderCode = () => readFileSync(join(import.meta.dir, "../fixtures/suppression-older/email.py"), "utf8").replace("suppress: a ", "suppress: customers ").replace("ann@old.example", "a@old.example");
const olderShape: Then = (from, back) => leavesOut(from, back).map((n) => (
  n.id === "nd_rule" ? { ...n, name: "On the opt-out list?", inputSchema: { suppressed: clear(from, "$.suppressed") }, rulesConditionalConfig: { rules: [{ id: "on_list", name: "On the list", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["suppressed"], operator: "True" }] } }] } }
  : { ...n, incomingEdges: [n.id === "nd_act" ? { sourceNode: "nd_rule", isDefaultRoute: true } : { sourceNode: "nd_rule", ruleId: "on_list" }] }));
/** Turns a play at Gate B into what an earlier gw left there: its steps, and a record without what they do. */
function builtEarlier(ref: PlayRef): void {
  writeFileSync(join(f.root, "clients/acme/suppression/customers.py"), olderCode());
  const { workflowId } = snapshotOf(f, ref)!;
  const older = new Map([{ id: "nd_list", code: olderCode() }, ...olderShape("nd_list", "nd_who")].map((n) => [n.id, n]));
  editTwin(f, (s) => {
    const w = s.workflows[workflowId]!;
    w.nodes = w.nodes.map((n) => ({ ...n, ...older.get(n.id) })) as typeof w.nodes;
  });
  const freeze = readDraftFreeze(f, ref, workflowId, "human");
  if (typeof freeze === "string") throw new Error(freeze);
  signSnapshot(f, ref, (s) => {
    s.draftNodes = freeze.draftNodes;
    for (const key of ["suppressionFrom", "suppressionHashes", "appliedLists", "onlyCheckedLists", "listSteps", "listTests"] as const) delete s[key];
    if (ref === mine) s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! };
  });
  if (ref === mine) savePlay(f, { ...loadPlay(f, ref), verifiedReportHash: reportHash(f, ref) });
}

for (const kind of ["function", "workflow"] as const) {
  test(`a ${kind} an earlier gw built says at Gate B what its list step lets through; a person may still approve it, and the command it gives builds the current step`, async () => {
    const atGate = async () => {
      const built = kind === "workflow" ? await builtInto(kind, { code }, true) : { ref: fn, ...(await functionAtGateB(holding, { names: true })) };
      builtEarlier(built.ref);
      return built;
    };
    const { ref, runner } = await atGate();
    const back = `gw reject acme/${ref.id} --gate B${kind === "workflow" ? " --to build" : ""} --comment "rebuild it with the current opt-out list step"`;
    const line = { text: `Opt-out lists this ${kind} checks: customers. An earlier gw built it. Its list step lets people on when it has no email or domain to look up, and no record says what the later steps do. To build it so that it stops them: ${back}`, tone: "warn" as const };
    expect(listLine(ref)).toEqual([line]);
    expect(draftDrift(f, ref, "human")).toEqual([]);
    approveB(ref);
    expect((await advance(f, ref, { runner })).status).toBe("done");
    // The saved list hasn't changed, so what is live isn't said to hold an old one.
    expect(saving().now.map((x) => x.ref)).not.toContain(`acme/${ref.id}`);

    const again = await atGate();
    decideGate(f, again.ref, { gate: "B", decision: "rejected", ...(kind === "workflow" ? { to: "build" as const } : {}), comment: "rebuild it with the current opt-out list step" });
    // Build copies the saved code, which is brought up to date first.
    const play = await advance(f, again.ref, { runner: again.runner });
    expect([play.stage, play.attempts.at(-1)!.errors]).toEqual(["gate_b", []]);
    expect(code()).toContain('"clear"');
    expect(listLine(again.ref)[0]!.text).not.toContain("An earlier gw");
    expect(snapshotOf(f, again.ref)!.listSteps).toEqual({ customers: ["nd_list"] });
  });
}

test("a play an earlier gw built, whose list step nothing uses, is refused at Gate B and Publish, in words that fit its step", async () => {
  for (const at of ["Gate B", "Publish"]) {
    const { ref, runner } = await builtInto("workflow", { code }, true);
    builtEarlier(ref);
    if (at === "Publish") approveB(ref);
    // Nothing reads what it finds.
    editTwin(f, (s) => void s.workflows[snapshotOf(f, ref)!.workflowId]!.nodes.forEach((n) => { if (["nd_rule", "nd_out"].includes(n.id)) (n as unknown as { inputSchema: unknown }).inputSchema = {}; }));
    const x = at === "Publish" ? (await advance(f, ref, { runner })).statusMessage! : said(() => approveB(ref));
    expect(x).toContain('no later step uses what the step "[GREENWARE] suppress: customers" finds, so whoever is on the list goes on like everyone else. Build puts the current step in its place, with a rule step after it that stops them');
    expect(x).toContain(`gw ${at === "Publish" ? "reopen" : "reject"} acme/mine --gate B`);
    // Its step has no `clear`, and nobody is told to look for one.
    expect(x).not.toMatch(/clear(?!ed)/);
    expect(docsFor(x)).toContain("#uses-whether-the-step");
  }
});

test("Build refuses a list step with the code of an earlier gw, though the list in it is current", async () => {
  for (const kind of ["function", "workflow"] as const) {
    const { play } = await builtInto(kind, { code: olderCode, then: olderShape }, true);
    expect([kind, play.stage, play.status, play.attempts.at(-1)!.errors]).toEqual([kind, "build", "manual", [
      'the step for the opt-out list "customers" holds the code an earlier gw wrote, which lets people on when it has nothing to look up. Copy clients/acme/suppression/customers.py into it unchanged, and send only whom it answers `clear` for onward',
    ]]);
  }
});

/* Without a saved list. */

test("without a saved list nobody is asked about hidden steps that no one named for one, and is told there is nothing to compare a named one with", async () => {
  const { runner } = await functionAtGateB(null, { unsaved: true });
  // As Build records it when Clay shows no step's code.
  signSnapshot(f, fn, (s) => void Object.assign(s, { uncheckedLists: ["Clay doesn't show the code of its steps"], uncheckedUnnamed: true }));
  expect(gateBReport(f, fn).problems.join()).not.toContain("opt-out lists not checked");
  expect(listLine(fn)).toEqual([{ text: "Opt-out lists this function applies: not known (none saved); Clay doesn't show the code of its steps", tone: "warn" }]);
  approveB(fn);
  expect(loadApproval(f, fn, "B")!.uncheckedCalls).toBeUndefined();
  // Saved since: that is a question nobody was asked.
  save("a@old.example");
  const stopped = await advance(f, fn, { runner });
  expect([stopped.stage, stopped.status, stopped.statusMessage]).toEqual(["publish", "blocked", expect.stringContaining("Nobody said yes to that at Gate B")]);

  const { play } = await functionAtGateB(hidden, { unsaved: true });
  expect(play.stage).toBe("gate_b");
  expect(snapshotOf(f, fn)!.uncheckedUnnamed).toBeUndefined();
  const lines = askedAt(fn)!.lines.join(" ");
  expect(lines).toContain("No opt-out list is saved for acme, so there is none to compare it with");
  expect(lines).not.toContain("people who opted out will be contacted");
  await functionAtGateB(hidden);
  expect(askedAt(fn)!.lines.join(" ")).toContain("If it holds an old list, people who opted out will be contacted. Compare the step with clients/acme/suppression/customers.py.");
});

test("Build records that hidden steps are named for no list", async () => {
  const runner = building("function", null);
  await functionAtGateB(null, { unsaved: true });
  decideGate(f, fn, { gate: "B", decision: "rejected", comment: "build it again" });
  const hides: Runner = { name: "scripted", async runStage(ctx) {
    const r = await runner.runStage(ctx);
    if (ctx.stage === "build") hideCode();
    return r;
  } };
  await advance(f, fn, { runner: hides });
  expect(snapshotOf(f, fn)).toMatchObject({ uncheckedUnnamed: true, uncheckedLists: [expect.stringContaining("Clay doesn't show the code of its steps")] });
});

test("a function an earlier gw built never says applies at Gate B: its record doesn't say what its steps do", async () => {
  await functionAtGateB(holding, { names: true });
  signSnapshot(f, fn, (s) => (delete s.suppressionHashes, delete s.suppressionFrom));
  expect(listLine(fn)).toEqual([{ text: "Opt-out lists this function checks: customers. An earlier gw built it. Its list step lets people on when it has no email or domain to look up, and no record says what the later steps do. To build it so that it stops them: gw reject acme/fn --gate B --comment \"rebuild it with the current opt-out list step\"", tone: "warn" }]);
});

/* Asked again only about what changed. */

test("a yes to a list step that is gone holds until that list is saved again; with hidden code, any list asks again", async () => {
  const { runner } = await askedForList();
  approveB(mine);
  expect((await advance(f, mine, { runner })).status).toBe("done");
  const wf = snapshotOf(f, mine)!.workflowId;
  const clean = readFileSync(join(f.root, ".greenware/twin/state.json"), "utf8");
  const partners = (...values: string[]) => saveSuppressionList(f, "acme", { name: "partners", kind: "domain", values, skipped: 0, source: "p.csv" });
  const yes = () => {
    const s = new Reads(f, mine, "a test");
    const { unchecked } = new ListGuard(f, "acme", readMapSync(s), s.clay.read).check(guardOf(mine).reach([wf]));
    rememberYes(f, "acme", unchecked);
    return unchecked;
  };
  stepGone(wf, "removed", false);
  expect(yes()).toMatchObject([{ gone: true, lists: { customers: suppressionListHash(f, "acme", "customers")! } }]);
  partners("p.example");
  expect(starting(mine, wf).unchecked).toEqual([]);
  expect(saving().said).toBe("");
  save("b@optedout.example");
  expect(starting(mine, wf).unchecked).toHaveLength(1);
  // One version without the step, and one whose code isn't shown: which list that one holds isn't known.
  writeFileSync(join(f.root, ".greenware/twin/state.json"), clean);
  const { before } = stepGone(wf, "removed", true);
  editTwin(f, (s) => s.workflows[wf]!.publishedGraphs[before]!.nodes.forEach((n) => delete n.code));
  expect(yes()).toMatchObject([{ why: expect.stringMatching(/is gone from its live version .*Clay doesn't show the code/) }]);
  expect(starting(mine, wf).unchecked).toEqual([]);
  partners("p.example", "r.example");
  expect(starting(mine, wf).unchecked).toHaveLength(1);
  // Hidden: which list the step holds is what nobody knows.
  writeFileSync(join(f.root, ".greenware/twin/state.json"), clean);
  republishWith(f, wf, () => {});
  hideCode();
  expect(yes()).toHaveLength(1);
  expect(starting(mine, wf).unchecked).toEqual([]);
  partners("p.example", "q.example");
  expect(starting(mine, wf).unchecked).toHaveLength(1);
});

test("what a person is asked about a step that is gone names no step to compare", async () => {
  const { runner } = await askedForList();
  approveB(mine);
  await advance(f, mine, { runner });
  stepGone(snapshotOf(f, mine)!.workflowId, "removed", false);
  await pausePlay(f, mine);
  const { unchecked, risk } = await previewResume(f, mine);
  expect(unchecked).toEqual(['acme/mine: the step for "customers" is gone, so people on it can be contacted']);
  expect(risk ?? "").toBe("");
});

/* What Clay didn't say, and what it said is gone. */

test("a routine isn't registered while its lists can't be read, and is told to try again, not to be built anew", async () => {
  const { runner } = await functionAtGateB(holding, { kind: "routine" });
  signSnapshot(f, fn, (s) => (delete s.suppressionHashes, delete s.suppressionFrom));
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  let held: string;
  try {
    held = /approval (aar_[A-Za-z0-9]+) is pending/.exec((await advance(f, fn, { runner })).statusMessage!)![1]!;
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(new ClayTwin(f.root).exec(["approvals", "approve", held], f.root)?.exitCode).toBe(0);
  resetForRetry(f, fn);
  // The source is read, and the function Clay made isn't.
  injectFault(f.root, { command: "workflows graph get", match: made()[0]!.id, kind: "error", exitCode: 1, code: "internal", message: "try later", times: 50 });
  const stopped = await advance(f, fn, { runner });
  expect(stopped.statusMessage).toContain("not registered as the routine");
  expect(stopped.statusMessage).toContain("Try again once Clay answers: gw retry acme/fn");
  expect(stopped.statusMessage).not.toContain("A new version puts it right");
});

test("a workflow deleted in Clay holds nothing: saving a list says nothing of it, retired or not, while any other failure is not known", async () => {
  await olderFunction();
  const id = made()[0]!.id;
  const retire = (status: "retired" | "done") => savePlay(f, { ...loadPlay(f, fn), status });
  editTwin(f, (s) => void delete s.workflows[id]);
  save("b@optedout.example");
  for (const status of ["done", "retired"] as const) {
    retire(status);
    expect([status, saving().now]).toEqual([status, []]);
  }
  retire("done");
  expect(starting(fn, id)).toEqual({ blocked: [], unchecked: [], paused: [] });
  // Clay only failed to say.
  injectFault(f.root, { command: "workflows get", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 50 });
  expect(saving().now.map((x) => x.ref)).toEqual(["acme/fn"]);
});

test("after gw check found the workflow deleted, the inbox says that it is gone, and nothing about its lists", async () => {
  await olderFunction();
  editTwin(f, (s) => void delete s.workflows[made()[0]!.id]);
  save("b@optedout.example");
  checkAll(f);
  expect(optOut()).toEqual([]);
  expect(listInbox(f).map((x) => x.title)).toContain("off in Clay: its workflow no longer exists");
});

test("a client without a saved list isn't asked about hidden steps nobody named for one, until a list is saved", async () => {
  const { runner } = await functionAtGateB(null, { unsaved: true });
  approveB(fn);
  await advance(f, fn, { runner });
  forgetLists(fn);
  hideCode();
  const id = made()[0]!.id;
  expect(starting(fn, id).unchecked).toEqual([]);
  save("b@optedout.example");
  expect(starting(fn, id).unchecked).toMatchObject([{ why: expect.stringContaining("Clay doesn't show the code of its steps") }]);
});

/* The name that is printed. */

test("a list is named as gw saves it, whatever the step calls it, and a step that names none gets the form", async () => {
  const names: Array<[string, string | null]> = [["Reseller Partners", "reseller-partners"], ["VIP_accounts", "vip-accounts"], ["customers", "customers"], ["customers (CSV)", "customers"], ["customers · 3 domains", "customers"], ["Do not contact – EU", "do-not-contact"], ["  Kunden & Co.", "kunden-co"], ["…", null]];
  for (const [said, name] of names) expect([said, stepNamedFor(`[GREENWARE] suppress: ${said}`)]).toEqual([said, name]);
  expect(stepNamedFor("Drop resellers")).toBeNull();
  const errors = async (name: string) => {
    copyOf(live);
    decideGate(f, mine, { gate: "B", decision: "rejected", comment: "never contact our three resellers" });
    return (await advance(f, mine, { runner: addsStep(() => 'SUPPRESSED = frozenset(["one.example"])\n', name) })).attempts.at(-1)!.errors[0]!;
  };
  expect(await errors("[GREENWARE] suppress: Reseller Partners")).toContain("gw client suppression acme reseller-partners --csv <file>, where the file");
  expect(await errors("[GREENWARE] suppress: VIP_accounts")).toContain("gw client suppression acme vip-accounts --csv <file>, where the file");
  expect(await errors("Drop resellers")).toContain("gw client suppression acme <name> --csv <file>, where `<name>` is lowercase letters, digits and dashes, and the file is a CSV");
});

test("steps Clay didn't show when only the second read of them failed stop the approval too", async () => {
  await functionAtGateB(holding);
  forgetLists(fn);
  // Before it: the review shown, the draft compared twice, and its steps read for the decision.
  injectFault(f.root, { command: "workflows graph get", kind: "error", exitCode: 1, code: "internal", message: "try later", skip: 4, times: 1 });
  expect(said(() => approveB(fn))).toContain("Gate B: cannot read which opt-out lists this function holds");
  expect(loadApproval(f, fn, "B")).toBeNull();
  approveB(fn);
});

test("a hidden live step named for a list, older than Build's record of it, is asked about though no list is saved", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  forgetLists(fn);
  hideCode();
  rmSync(join(f.root, "clients/acme/suppression"), { recursive: true });
  expect(starting(fn, made()[0]!.id).unchecked).toMatchObject([{ why: expect.stringContaining('its steps "[GREENWARE] suppress: customers"') }]);
});
